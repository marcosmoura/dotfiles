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
 * `GET /api/oauth/usage`. Its `limits` list names exactly the windows the
 * account has: `{ kind, percent, resets_at, scope }`, where `session` is the
 * five-hour window, `weekly_all` the seven-day one, and `weekly_scoped` a
 * seven-day one for the model in `scope.model.display_name`. A reply without
 * it falls back to `{ five_hour: { utilization, resets_at }, seven_day: ... }`,
 * where `fiveHour: false` (Ultra) leaves out the five-hour window.
 */
export function parseAnthropicUsage(body: unknown, { fiveHour = true } = {}): Meter[] {
  if (!isObject(body)) {
    throw new Error('unexpected usage response');
  }
  const listed = Array.isArray(body.limits) ? body.limits.flatMap(limitMeter) : [];
  if (listed.length > 0) {
    return listed;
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

/** One entry of the usage reply's `limits` as a meter (`5h`, `7d`, `Fable`), or none for a kind it does not know. */
function limitMeter(limit: unknown): Meter[] {
  if (!isObject(limit)) {
    return [];
  }
  const percent = num(limit.percent);
  if (percent === undefined) {
    return [];
  }
  let label: string;
  if (limit.kind === 'session') {
    label = '5h';
  } else if (limit.kind === 'weekly_all') {
    label = '7d';
  } else if (limit.kind === 'weekly_scoped') {
    const model = isObject(limit.scope) && isObject(limit.scope.model) ? limit.scope.model : {};
    const name = typeof model.display_name === 'string' ? model.display_name.trim() : '';
    if (!name) {
      return [];
    }
    label = name.replace(/^Claude /, '');
  } else {
    return [];
  }
  const resetsAt = typeof limit.resets_at === 'string' ? Date.parse(limit.resets_at) : Number.NaN;
  return [
    {
      label,
      percent,
      ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
      ...(percent >= 100 ? { limited: true } : {}),
    },
  ];
}

export interface ClaudeCodeLogin {
  token: string;
  /** Ultra has no five-hour window. */
  ultra: boolean;
}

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
    // Max is Max at every tier (5x, 20x); only an Ultra subscription is Ultra.
    const ultra =
      type === 'ultra' || (typeof rateLimitTier === 'string' && /ultra/i.test(rateLimitTier));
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

// --- Formatting ---

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A moment in local time, to the nearest minute: `Dec 12 at 10am`, `Dec 12 at 3:30pm`. */
export function formatResetAt(ms: number): string {
  const date = new Date(Math.round(ms / 60_000) * 60_000);
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const clock = `${hours % 12 || 12}${minutes ? `:${String(minutes).padStart(2, '0')}` : ''}`;
  return `${MONTHS[date.getMonth()]} ${date.getDate()} at ${clock}${hours < 12 ? 'am' : 'pm'}`;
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
 * When the most constrained window resets, in epoch milliseconds: an
 * exhausted window first, else the most used one that reports a reset.
 */
export function nextReset(meters: Meter[], now: number): number | undefined {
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
  return pick?.resetsAt;
}

export type Severity = 'normal' | 'warning' | 'error';

export function severity(item: Meter): Severity {
  if (item.limited || item.percent >= 100) {
    return 'error';
  }
  if (item.percent >= 70) {
    return 'warning';
  }
  return 'normal';
}
