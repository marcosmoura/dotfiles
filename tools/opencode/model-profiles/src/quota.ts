/**
 * Provider quota: one normalized shape for every source, plus the parsers and
 * fetchers that fill it. Everything here is pure or takes its I/O as an
 * argument, so it is testable without a network or credentials.
 */

export interface Meter {
  /** Short window label, e.g. `5h`, `7d`, `wk`. */
  label: string;
  /** Used share of the window, 0-100 (may exceed 100 when over the limit). */
  percent: number;
  /** Epoch milliseconds when the window resets. */
  resetsAt?: number;
  limited?: boolean;
}

export type Quota =
  /** `monthSpend`: USD spent this calendar month (UTC), when an Admin API key reports it. */
  | { status: 'ok'; meters: Meter[]; monthSpend?: number }
  /** No quota source; `hint` (shown instead of `n/a`) says why when known. */
  | { status: 'unsupported'; hint?: string }
  | { status: 'error'; message: string };

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

// --- Claude subscription (claude-agent, or an Anthropic OAuth credential) ---

export const ANTHROPIC_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
/**
 * Anthropic throttles the usage endpoint hard for generic clients (HTTP 429)
 * but not for Claude Code, so the request identifies as Claude Code.
 */
export const CLAUDE_CODE_USER_AGENT = 'claude-code/2.1.0';

/**
 * `GET /api/oauth/usage`: `{ five_hour: { utilization, resets_at }, seven_day: ... }`.
 * Ultra has no five-hour window, so `fiveHour: false` leaves it out.
 */
export function parseAnthropicUsage(body: unknown, { fiveHour = true } = {}): Meter[] {
  if (!isObject(body)) {
    throw new Error('unexpected usage response');
  }
  const windows: Array<[string, string]> = [
    ...(fiveHour ? [['five_hour', '5h'] as [string, string]] : []),
    ['seven_day', '7d'],
  ];
  const meters: Meter[] = [];
  for (const [key, label] of windows) {
    const window = body[key];
    // A window with no usage yet comes back as null: nothing used, no reset.
    if (window === null) {
      meters.push({ label, percent: 0 });
      continue;
    }
    if (!isObject(window)) {
      continue;
    }
    const percent = num(window.utilization);
    if (percent === undefined) {
      continue;
    }
    const resetsAt =
      typeof window.resets_at === 'string' ? Date.parse(window.resets_at) : Number.NaN;
    meters.push({
      label,
      percent,
      ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
      ...(percent >= 100 ? { limited: true } : {}),
    });
  }
  return meters;
}

export interface ClaudeCodeLogin {
  token: string;
  /** Ultra has no five-hour window. */
  ultra: boolean;
}

/** `default_claude_max_20x` -> `20x`. */
const tierMultiplier = (tier: unknown): string | undefined =>
  typeof tier === 'string' ? /_(\d+x)$/.exec(tier)?.[1] : undefined;

/** The access token Claude Code keeps in its credentials JSON, and whether it is Ultra. */
export function claudeCodeLogin(raw: string): ClaudeCodeLogin | undefined {
  try {
    const data = JSON.parse(raw) as unknown;
    if (!isObject(data) || !isObject(data.claudeAiOauth)) {
      return undefined;
    }
    const { accessToken, subscriptionType, rateLimitTier } = data.claudeAiOauth;
    if (typeof accessToken !== 'string' || accessToken === '') {
      return undefined;
    }
    const type = typeof subscriptionType === 'string' ? subscriptionType.toLowerCase() : '';
    const multiplier = tierMultiplier(rateLimitTier);
    // Max 20x is the Ultra plan; Claude Code records it as `max` on a 20x tier.
    const ultra =
      type === 'ultra' ||
      (type === 'max' && multiplier === '20x') ||
      (typeof rateLimitTier === 'string' && /ultra/i.test(rateLimitTier));
    return { token: accessToken, ultra };
  } catch {
    return undefined;
  }
}

export async function fetchAnthropicUsage(
  token: string,
  fetcher: Fetch,
  options?: { fiveHour?: boolean },
): Promise<Meter[]> {
  const response = await fetcher(ANTHROPIC_USAGE_URL, {
    headers: {
      authorization: `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'user-agent': CLAUDE_CODE_USER_AGENT,
      accept: 'application/json',
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Anthropic usage: HTTP ${response.status}`);
  }
  return parseAnthropicUsage(await response.json(), options);
}

// --- Anthropic API key (rate-limit headers of each response) ---

/**
 * An API key has no quota, only per-minute rate limits, reported on every
 * response as `anthropic-ratelimit-<kind>-{limit,remaining,reset}`.
 */
export function parseAnthropicRateLimits(headers: Headers): Meter[] {
  const kinds: Array<[string, string]> = [
    ['requests', 'req'],
    ['input-tokens', 'in'],
    ['output-tokens', 'out'],
  ];
  const meters: Meter[] = [];
  for (const [kind, label] of kinds) {
    const rawRemaining = headers.get(`anthropic-ratelimit-${kind}-remaining`);
    const limit = Number(headers.get(`anthropic-ratelimit-${kind}-limit`));
    const remaining = Number(rawRemaining);
    if (rawRemaining === null || !(limit > 0) || !Number.isFinite(remaining)) {
      continue;
    }
    const percent = ((limit - remaining) / limit) * 100;
    const resetsAt = Date.parse(headers.get(`anthropic-ratelimit-${kind}-reset`) ?? '');
    meters.push({
      label,
      percent,
      ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
      ...(remaining <= 0 ? { limited: true } : {}),
    });
  }
  return meters;
}

// --- Anthropic Admin API key (organization spend) ---

/**
 * There is no endpoint for the prepaid credit balance; the Admin API cost
 * report is the closest: spend per day, in cents as decimal strings.
 */
export const ANTHROPIC_COST_URL = 'https://api.anthropic.com/v1/organizations/cost_report';

export function parseAnthropicCost(body: unknown): { dollars: number; nextPage?: string } {
  if (!isObject(body) || !Array.isArray(body.data)) {
    throw new Error('unexpected cost response');
  }
  let cents = 0;
  for (const bucket of body.data) {
    if (!isObject(bucket) || !Array.isArray(bucket.results)) {
      continue;
    }
    for (const result of bucket.results) {
      if (!isObject(result) || result.currency !== 'USD') {
        continue;
      }
      const amount = Number(result.amount);
      if (Number.isFinite(amount)) {
        cents += amount;
      }
    }
  }
  const nextPage =
    body.has_more === true && typeof body.next_page === 'string' ? body.next_page : undefined;
  return { dollars: cents / 100, ...(nextPage ? { nextPage } : {}) };
}

/** USD spent since the start of the current month (UTC). */
export async function fetchAnthropicMonthSpend(
  adminKey: string,
  fetcher: Fetch,
  now: number,
): Promise<number> {
  const today = new Date(now);
  const start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1))
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');
  let dollars = 0;
  let page: string | undefined;
  do {
    const url = new URL(ANTHROPIC_COST_URL);
    url.searchParams.set('starting_at', start);
    url.searchParams.set('limit', '31');
    if (page) {
      url.searchParams.set('page', page);
    }
    const response = await fetcher(url.toString(), {
      headers: {
        'x-api-key': adminKey,
        'anthropic-version': '2023-06-01',
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`Anthropic cost report: HTTP ${response.status}`);
    }
    const result = parseAnthropicCost(await response.json());
    dollars += result.dollars;
    page = result.nextPage;
  } while (page);
  return dollars;
}

/** A window whose reset has passed is empty again. */
export function expireMeters(meters: Meter[], now: number): Meter[] {
  return meters.map((item) =>
    item.resetsAt !== undefined && item.resetsAt <= now ? { label: item.label, percent: 0 } : item,
  );
}

// --- OpenCode workspace (opencode-go, opencode) ---

export interface OpenCodeLimits {
  budgets: Array<{
    limit: number;
    spent: number;
    coverage: 'all' | 'models';
    models: Array<{ providerID: string }>;
    resetsAt: number;
  }>;
}

/**
 * `client.experimental.usage.limits`: a Zen provider is covered by the Console
 * workspace budgets that apply to it. OpenCode only returns data when its
 * `opencode` integration is signed in to the Console.
 */
export function openCodeQuota(providerID: string, data: OpenCodeLimits | null): Quota {
  if (!data) {
    return { status: 'unsupported', hint: 'sign in to Console' };
  }
  const budgets = data.budgets.filter(
    (budget) =>
      budget.coverage === 'all' || budget.models.some((model) => model.providerID === providerID),
  );
  if (budgets.length === 0) {
    return { status: 'unsupported', hint: 'no budget' };
  }
  return {
    status: 'ok',
    meters: budgets.map((budget) => {
      const percent = budget.limit > 0 ? (budget.spent / budget.limit) * 100 : 0;
      return {
        label: `$${budget.limit}`,
        percent,
        resetsAt: budget.resetsAt,
        ...(percent >= 100 ? { limited: true } : {}),
      };
    }),
  };
}

/**
 * `GET https://opencode.ai/zen/go/v1/usage`, the endpoint OpenCode itself reads
 * Go usage from. It accepts the Go API key, so it works without a Console
 * sign-in: `{ usage: { rolling|weekly|monthly: { status, percent, resetsAt } } }`.
 */
export const GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';

const toMillis = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
};

export function parseGoUsage(body: unknown): Meter[] {
  if (!isObject(body) || !isObject(body.usage)) {
    throw new Error('unexpected Go usage response');
  }
  const windows: Array<[string, string]> = [
    ['rolling', '5h'],
    ['weekly', 'wk'],
    ['monthly', 'mo'],
  ];
  const meters: Meter[] = [];
  for (const [key, label] of windows) {
    const window = body.usage[key];
    if (!isObject(window)) {
      continue;
    }
    const percent = num(window.percent);
    if (percent === undefined) {
      continue;
    }
    const resetsAt = toMillis(window.resetsAt);
    meters.push({
      label,
      percent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(window.status === 'rate-limited' || percent >= 100 ? { limited: true } : {}),
    });
  }
  return meters;
}

export async function fetchGoUsage(key: string, fetcher: Fetch): Promise<Meter[]> {
  const response = await fetcher(GO_USAGE_URL, {
    headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Go usage: HTTP ${response.status}`);
  }
  return parseGoUsage(await response.json());
}

// --- Antigravity (google provider, antigravity-* models) ---

/** opencode-antigravity-auth serves Antigravity models as `google/antigravity-*`. */
export const isAntigravityModel = (modelID: string): boolean => modelID.startsWith('antigravity-');

export type AntigravityPool = 'gemini' | '3p';

/** Which Antigravity quota pool backs `modelID` (`gemini` vs third-party `3p` Claude/GPT). */
export function antigravityPool(modelID: string): AntigravityPool {
  const name = modelID.replace(/^antigravity-/i, '').toLowerCase();
  return name.includes('claude') || name.includes('gpt') ? '3p' : 'gemini';
}

/** The endpoints opencode-antigravity-auth reads quota and project context from. */
export const ANTIGRAVITY_USAGE_URL =
  'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels';
export const ANTIGRAVITY_QUOTA_SUMMARY_URL =
  'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary';
export const ANTIGRAVITY_LOAD_CODE_ASSIST_URL =
  'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist';
export const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const ANTIGRAVITY_USER_AGENT =
  'antigravity/hub/2.24.0 (aidev_client; os_type=darwin; arch=arm64; cl=1000335682)';

export interface AntigravityAccount {
  refreshToken: string;
  projectId?: string;
}

/**
 * Picks the active enabled account for `modelID`'s family from
 * `opencode-antigravity-auth`'s `antigravity-accounts.json`.
 */
export function parseAntigravityAccounts(
  raw: string,
  modelID?: string,
): AntigravityAccount | undefined {
  try {
    const data = JSON.parse(raw) as unknown;
    if (!isObject(data) || !Array.isArray(data.accounts)) {
      return undefined;
    }
    const family = modelID?.toLowerCase().includes('claude') ? 'claude' : 'gemini';
    const byFamily = isObject(data.activeIndexByFamily)
      ? data.activeIndexByFamily[family]
      : undefined;
    const rawIndex = byFamily ?? data.activeIndex;
    const index =
      typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;

    const valid = (
      entry: unknown,
    ): entry is { refreshToken: string; projectId?: unknown; managedProjectId?: unknown } =>
      isObject(entry) &&
      entry.enabled !== false &&
      typeof entry.refreshToken === 'string' &&
      entry.refreshToken !== '';

    const candidate = data.accounts[index];
    const picked = valid(candidate) ? candidate : data.accounts.find(valid);
    if (!picked) {
      return undefined;
    }
    const projectId =
      typeof picked.managedProjectId === 'string' && picked.managedProjectId
        ? picked.managedProjectId
        : typeof picked.projectId === 'string' && picked.projectId
          ? picked.projectId
          : undefined;
    return { refreshToken: picked.refreshToken, ...(projectId ? { projectId } : {}) };
  } catch {
    return undefined;
  }
}

/** Parses `refreshToken|projectId|managedProjectId` packed by opencode-antigravity-auth. */
export function parseAntigravityRefreshParts(refresh: string): {
  refreshToken: string;
  projectId?: string;
} {
  const [refreshToken = '', projectId = '', managedProjectId = ''] = refresh.split('|');
  const resolved = managedProjectId || projectId || undefined;
  return { refreshToken, ...(resolved ? { projectId: resolved } : {}) };
}

export function parseLoadCodeAssistProject(body: unknown): string | undefined {
  if (!isObject(body)) {
    return undefined;
  }
  const project = body.cloudaicompanionProject;
  const raw = typeof project === 'string' ? project : isObject(project) ? project.id : undefined;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed || undefined;
}

export async function fetchAntigravityProjectId(
  token: string,
  fetcher: Fetch,
): Promise<string | undefined> {
  try {
    const response = await fetcher(ANTIGRAVITY_LOAD_CODE_ASSIST_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'user-agent': ANTIGRAVITY_USER_AGENT,
      },
      body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      return undefined;
    }
    return parseLoadCodeAssistProject(await response.json());
  } catch {
    return undefined;
  }
}

export async function refreshGoogleAccessToken(
  refreshToken: string,
  client: { clientId: string; clientSecret: string },
  fetcher: Fetch,
): Promise<{ accessToken: string; expiresAt: number }> {
  const startedAt = Date.now();
  const response = await fetcher(GOOGLE_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: client.clientId,
      client_secret: client.clientSecret,
    }).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Google OAuth refresh: HTTP ${response.status}`);
  }
  const payload = (await response.json()) as unknown;
  if (!isObject(payload) || typeof payload.access_token !== 'string' || !payload.access_token) {
    throw new Error('unexpected Google OAuth refresh response');
  }
  const expiresIn = num(payload.expires_in) ?? 3600;
  return {
    accessToken: payload.access_token,
    expiresAt: startedAt + (expiresIn > 0 ? expiresIn : 3600) * 1000,
  };
}

const summaryGroupPool = (group: Record<string, unknown>): AntigravityPool | undefined => {
  const bucketsText = Array.isArray(group.buckets)
    ? group.buckets
        .filter(isObject)
        .map((bucket) => bucket.bucketId)
        .filter((part): part is string => typeof part === 'string')
        .join(' ')
    : '';
  const text = [group.displayName, group.description, bucketsText]
    .filter((part): part is string => typeof part === 'string')
    .join(' ')
    .toLowerCase();
  if (text.includes('claude') || text.includes('gpt') || /\b3p\b|3p-/.test(text)) {
    return '3p';
  }
  if (text.includes('gemini')) {
    return 'gemini';
  }
  return undefined;
};

const summaryBucketWindow = (bucket: Record<string, unknown>): '5h' | '7d' | undefined => {
  const win = typeof bucket.window === 'string' ? bucket.window.toLowerCase() : '';
  if (win === '5h') {
    return '5h';
  }
  if (win === 'weekly' || win === '7d') {
    return '7d';
  }
  const text = [bucket.bucketId, bucket.displayName]
    .filter((part): part is string => typeof part === 'string')
    .join(' ')
    .toLowerCase();
  if (/\b5h\b|5h-|five[- ]hour|session/.test(text)) {
    return '5h';
  }
  if (/weekly|\b7d\b/.test(text)) {
    return '7d';
  }
  return undefined;
};

/**
 * `POST /v1internal:retrieveUserQuotaSummary`:
 * `{ groups: [{ displayName, description, buckets: [{ bucketId, window, remainingFraction, resetTime }] }] }`.
 * Returns `[5h, 7d]` meters for the selected model's quota group (`gemini` vs `3p`).
 */
export function parseAntigravityQuotaSummary(body: unknown, modelID?: string): Meter[] {
  if (!isObject(body)) {
    throw new Error('unexpected Antigravity quota summary');
  }
  const rawGroups = Array.isArray(body.groups)
    ? body.groups
    : isObject(body.quotaSummary) && Array.isArray(body.quotaSummary.groups)
      ? body.quotaSummary.groups
      : undefined;
  if (!rawGroups) {
    throw new Error('unexpected Antigravity quota summary');
  }
  const targetPool: AntigravityPool = modelID ? antigravityPool(modelID) : 'gemini';
  const candidates = rawGroups.filter(isObject).filter((g) => summaryGroupPool(g) === targetPool);
  if (candidates.length === 0) {
    return [];
  }
  // If Google returns a model-specific Gemini group (e.g. "Gemini 4 Argon"),
  // match it for that model while keeping the general Gemini group for others.
  const modelLower = modelID?.toLowerCase() ?? '';
  const group =
    (targetPool === 'gemini' && modelLower.includes('argon')
      ? candidates.find((g) =>
          String(g.displayName ?? '')
            .toLowerCase()
            .includes('argon'),
        )
      : undefined) ??
    candidates.find(
      (g) =>
        !String(g.displayName ?? '')
          .toLowerCase()
          .includes('argon'),
    ) ??
    candidates[0]!;

  if (!Array.isArray(group.buckets)) {
    return [];
  }
  const windows = new Map<'5h' | '7d', { remaining: number; resetsAt?: number }>();
  for (const bucket of group.buckets) {
    if (!isObject(bucket) || bucket.disabled === true) {
      continue;
    }
    const label = summaryBucketWindow(bucket);
    if (!label) {
      continue;
    }
    const rawFraction =
      num(bucket.remainingFraction) ??
      (isObject(bucket.remaining) ? num(bucket.remaining.remainingFraction) : undefined);
    const resetsAt = toMillis(bucket.resetTime);
    if (rawFraction === undefined && resetsAt === undefined) {
      continue;
    }
    const remaining = Math.min(1, Math.max(0, rawFraction ?? 0));
    const current = windows.get(label);
    if (!current || remaining < current.remaining) {
      windows.set(label, { remaining, ...(resetsAt !== undefined ? { resetsAt } : {}) });
    } else if (
      remaining === current.remaining &&
      current.resetsAt === undefined &&
      resetsAt !== undefined
    ) {
      current.resetsAt = resetsAt;
    }
  }
  return (['5h', '7d'] as const).flatMap((label) => {
    const entry = windows.get(label);
    if (!entry) {
      return [];
    }
    const percent = (1 - entry.remaining) * 100;
    return [
      {
        label,
        percent,
        ...(entry.resetsAt !== undefined ? { resetsAt: entry.resetsAt } : {}),
        ...(percent >= 100 ? { limited: true } : {}),
      },
    ];
  });
}

const ANTIGRAVITY_GROUPS = ['Claude', 'Gemini Pro', 'Gemini Flash'] as const;
type AntigravityGroup = (typeof ANTIGRAVITY_GROUPS)[number];

const antigravityGroup = (name: string): AntigravityGroup | undefined => {
  if (name.includes('claude')) {
    return 'Claude';
  }
  if (!name.includes('gemini')) {
    return undefined;
  }
  return name.includes('flash') ? 'Gemini Flash' : 'Gemini Pro';
};

/**
 * `{ models: { [id]: { displayName, modelName, disabled, quotaInfo: { remainingFraction, resetTime } } } }`.
 * Models share a pool per group; each group reports its most used model.
 */
export function parseAntigravityUsage(body: unknown): Meter[] {
  if (!isObject(body) || !isObject(body.models)) {
    throw new Error('unexpected Antigravity usage response');
  }
  const pools = new Map<AntigravityGroup, { remaining: number; resetsAt?: number }>();
  for (const [modelID, model] of Object.entries(body.models)) {
    if (!isObject(model) || model.disabled === true || !isObject(model.quotaInfo)) {
      continue;
    }
    const name = [modelID, model.displayName, model.modelName]
      .filter((part) => typeof part === 'string')
      .join(' ')
      .toLowerCase();
    const group = antigravityGroup(name);
    if (!group) {
      continue;
    }
    // A quota without a readable fraction is treated as exhausted.
    const remaining = Math.min(1, Math.max(0, num(model.quotaInfo.remainingFraction) ?? 0));
    const resetsAt = toMillis(model.quotaInfo.resetTime);
    const pool = pools.get(group);
    if (!pool || remaining < pool.remaining) {
      pools.set(group, { remaining, ...(resetsAt !== undefined ? { resetsAt } : {}) });
    } else if (
      remaining === pool.remaining &&
      pool.resetsAt === undefined &&
      resetsAt !== undefined
    ) {
      pool.resetsAt = resetsAt;
    }
  }
  return ANTIGRAVITY_GROUPS.flatMap((label) => {
    const pool = pools.get(label);
    if (!pool) {
      return [];
    }
    const percent = (1 - pool.remaining) * 100;
    return [
      {
        label,
        percent,
        ...(pool.resetsAt !== undefined ? { resetsAt: pool.resetsAt } : {}),
        ...(percent >= 100 ? { limited: true } : {}),
      },
    ];
  });
}

export async function fetchAntigravityUsage(
  token: string,
  fetcher: Fetch,
  projectId?: string,
): Promise<Meter[]> {
  const response = await fetcher(ANTIGRAVITY_USAGE_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'user-agent': ANTIGRAVITY_USER_AGENT,
    },
    body: JSON.stringify(projectId ? { project: projectId } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Antigravity usage: HTTP ${response.status}`);
  }
  return parseAntigravityUsage(await response.json());
}

/**
 * Queries Antigravity's `retrieveUserQuotaSummary` for the selected model's
 * 5h and 7d windows, falling back to `fetchAvailableModels` (5h only) when
 * the summary endpoint is unavailable or returns no buckets for the pool.
 */
export async function fetchAntigravityQuota(
  token: string,
  fetcher: Fetch,
  options?: { modelID?: string; projectId?: string },
): Promise<Meter[]> {
  const modelID = options?.modelID;
  const projectId = options?.projectId;
  try {
    const response = await fetcher(ANTIGRAVITY_QUOTA_SUMMARY_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'user-agent': ANTIGRAVITY_USER_AGENT,
      },
      body: JSON.stringify(projectId ? { project: projectId } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) {
      const meters = parseAntigravityQuotaSummary(await response.json(), modelID);
      if (meters.length > 0) {
        return meters;
      }
    }
  } catch {
    // Fall back to fetchAvailableModels below.
  }
  const pools = await fetchAntigravityUsage(token, fetcher, projectId);
  if (!modelID) {
    return pools;
  }
  const name = modelID.replace(/^antigravity-/i, '').toLowerCase();
  const group: AntigravityGroup =
    name.includes('claude') || name.includes('gpt')
      ? 'Claude'
      : name.includes('flash')
        ? 'Gemini Flash'
        : 'Gemini Pro';
  const match = pools.find((item) => item.label === group);
  return match ? [{ ...match, label: '5h' }] : pools;
}

// --- Formatting ---

export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  }
  const days = Math.floor(hours / 24);
  return `${days}d${hours % 24 ? ` ${hours % 24}h` : ''}`;
}

/** `$12.34`. */
export function formatSpend(dollars: number): string {
  return `$${dollars.toFixed(2)}`;
}

/** `5h 23%`. */
export function formatMeter(item: Meter): string {
  return `${item.label} ${Math.round(item.percent)}%`;
}

/**
 * How long until the most constrained window resets, e.g. `2d 4h`: an
 * exhausted window first, else the most used one that reports a reset.
 */
export function nextReset(meters: Meter[], now: number): string | undefined {
  const candidates = meters.filter((item) => item.resetsAt !== undefined && item.resetsAt > now);
  const pick = candidates.reduce<Meter | undefined>((best, item) => {
    if (!best) {
      return item;
    }
    if (Boolean(item.limited) !== Boolean(best.limited)) {
      return item.limited ? item : best;
    }
    return item.percent > best.percent ? item : best;
  }, undefined);
  return pick ? formatDuration(pick.resetsAt! - now) : undefined;
}

export type Severity = 'normal' | 'warning' | 'error';

export function severity(item: Meter): Severity {
  if (item.limited || item.percent >= 100) {
    return 'error';
  }
  if (item.percent >= 80) {
    return 'warning';
  }
  return 'normal';
}
