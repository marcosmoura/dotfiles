import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { Plugin } from '@opencode/plugin';

import {
  claudeCodeLogin,
  expireMeters,
  fetchAnthropicMonthSpend,
  fetchAnthropicUsage,
  fetchAntigravityProjectId,
  fetchAntigravityQuota,
  fetchGoUsage,
  isAntigravityModel,
  parseAnthropicRateLimits,
  parseAntigravityAccounts,
  parseAntigravityRefreshParts,
  refreshGoogleAccessToken,
  type AntigravityAccount,
  type Fetch,
  type Meter,
  type Quota,
} from './quota.js';
import { ModelProfilesRpc } from './rpc.js';

type Credential =
  | { type: 'oauth'; access: string; expires?: number; refresh?: string }
  | { type: 'key'; key: string }
  | { type: 'external' };

export interface QuotaDeps {
  /** The integration that authenticates a provider, if any. */
  integrationOf(providerID: string): Promise<string | undefined>;
  /** The active credential of an integration, if any. */
  credentialOf(integrationID: string): Promise<Credential | undefined>;
  /** Claude Code's stored credentials JSON (used by the claude-agent provider). */
  claudeCodeCredentials(): Promise<string | undefined>;
  /** Active account in opencode-antigravity-auth's pool for `modelID`, if any. */
  antigravityAccount?(modelID: string): Promise<AntigravityAccount | undefined>;
  /** OAuth client used to refresh Antigravity pool tokens. */
  antigravityOAuthClient?(): Promise<{ clientId: string; clientSecret: string } | undefined>;
  /** The rate limits of the provider's latest response, if any was seen. */
  rateLimits(providerID: string): Meter[] | undefined;
  fetch: Fetch;
}

const errorQuota = (error: unknown): Quota => ({
  status: 'error',
  message: error instanceof Error ? error.message : String(error),
});

/**
 * claude-agent runs through the Claude Agent SDK, which signs in with Claude
 * Code's own subscription login rather than an OpenCode integration. It needs
 * nothing from OpenCode, so the TUI calls this directly.
 */
export async function claudeAgentQuota(
  deps: Pick<QuotaDeps, 'claudeCodeCredentials' | 'fetch'>,
): Promise<Quota> {
  try {
    const raw = await deps.claudeCodeCredentials();
    const login = raw ? claudeCodeLogin(raw) : undefined;
    if (!login) {
      return { status: 'error', message: 'Claude Code is not signed in' };
    }
    const meters = await fetchAnthropicUsage(login.token, deps.fetch, { fiveHour: !login.ultra });
    return { status: 'ok', meters };
  } catch (error) {
    return errorQuota(error);
  }
}

/** Fetch Claude Code's usage at most this often, across every open TUI. */
export const CLAUDE_USAGE_TTL = 5 * 60_000;
/** After a rate limit (HTTP 429), wait this long before asking again. */
export const CLAUDE_USAGE_BACKOFF = 15 * 60_000;

interface ClaudeUsageCache {
  checkedAt: number;
  /** The last successful answer, shown while fresh, rate limited or failing. */
  quota?: Extract<Quota, { status: 'ok' }>;
  limitedUntil?: number;
}

export interface ClaudeUsageCacheDeps extends Pick<QuotaDeps, 'claudeCodeCredentials' | 'fetch'> {
  readCache(): Promise<string | undefined>;
  writeCache(text: string): Promise<void>;
  now(): number;
}

/**
 * claudeAgentQuota behind a cache shared through a file, so several open TUIs
 * (each refreshing after every turn) make one request per TTL between them.
 * Anthropic rate-limits the usage endpoint; a 429 backs off and keeps showing
 * the last known meters.
 */
export async function cachedClaudeAgentQuota(deps: ClaudeUsageCacheDeps): Promise<Quota> {
  const now = deps.now();
  let cache: ClaudeUsageCache | undefined;
  try {
    const raw = await deps.readCache();
    cache = raw ? (JSON.parse(raw) as ClaudeUsageCache) : undefined;
  } catch {
    cache = undefined;
  }
  const last = cache?.quota;
  const limited: Quota = last ?? { status: 'unsupported', hint: 'rate limited' };
  if (cache?.limitedUntil !== undefined && cache.limitedUntil > now) {
    return limited;
  }
  if (last && cache && now - cache.checkedAt < CLAUDE_USAGE_TTL) {
    return last;
  }

  const quota = await claudeAgentQuota(deps);
  const save = (next: ClaudeUsageCache) => deps.writeCache(JSON.stringify(next)).catch(() => {});
  if (quota.status === 'ok') {
    await save({ checkedAt: now, quota });
    return quota;
  }
  if (quota.status === 'error' && quota.message.includes('HTTP 429')) {
    await save({
      checkedAt: now,
      limitedUntil: now + CLAUDE_USAGE_BACKOFF,
      ...(last ? { quota: last } : {}),
    });
    return limited;
  }
  return quota;
}

const CLAUDE_USAGE_CACHE = join(
  homedir(),
  '.cache',
  'opencode-model-profiles',
  'claude-agent-usage.json',
);

/** The file-backed cache the TUI uses. */
export const claudeUsageCacheDeps: ClaudeUsageCacheDeps = {
  claudeCodeCredentials: () => readClaudeCodeKeychain(),
  fetch: (url, init) => fetch(url, init),
  now: () => Date.now(),
  readCache: () => readFile(CLAUDE_USAGE_CACHE, 'utf8').catch(() => undefined),
  writeCache: async (text) => {
    await mkdir(dirname(CLAUDE_USAGE_CACHE), { recursive: true });
    const temp = `${CLAUDE_USAGE_CACHE}.${process.pid}.tmp`;
    await writeFile(temp, text);
    await rename(temp, CLAUDE_USAGE_CACHE);
  },
};

/**
 * An Anthropic Admin API key (`sk-ant-admin...`), kept in the login Keychain:
 * `security add-generic-password -s anthropic-admin-key -a "$USER" -w`.
 */
const readAnthropicAdminKey = (): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFile(
      '/usr/bin/security',
      ['find-generic-password', '-s', 'anthropic-admin-key', '-w'],
      { timeout: 5_000 },
      (error, stdout) => resolve(error ? undefined : stdout.trim() || undefined),
    );
  });
/** The cost report lags by minutes; fetch it at most this often. */
export const ANTHROPIC_SPEND_TTL = 5 * 60_000;

let spendCache: { checkedAt: number; dollars: number } | undefined;

/** This month's organization spend, or undefined when no Admin API key is set up. */
export async function anthropicMonthSpend(): Promise<number | undefined> {
  const now = Date.now();
  if (spendCache && now - spendCache.checkedAt < ANTHROPIC_SPEND_TTL) {
    return spendCache.dollars;
  }
  const key = await readAnthropicAdminKey();
  if (!key) {
    return undefined;
  }
  const dollars = await fetchAnthropicMonthSpend(key, (url, init) => fetch(url, init), now);
  spendCache = { checkedAt: now, dollars };
  return dollars;
}

interface CachedAntigravityAuth {
  accessToken: string;
  expiresAt: number;
  projectId?: string;
}

const antigravityTokenCache = new WeakMap<Fetch, Map<string, CachedAntigravityAuth>>();
const antigravityProjectCache = new WeakMap<Fetch, Map<string, string | undefined>>();

const tokenCacheFor = (fetcher: Fetch) => {
  let cache = antigravityTokenCache.get(fetcher);
  if (!cache) {
    cache = new Map();
    antigravityTokenCache.set(fetcher, cache);
  }
  return cache;
};

const projectCacheFor = (fetcher: Fetch) => {
  let cache = antigravityProjectCache.get(fetcher);
  if (!cache) {
    cache = new Map();
    antigravityProjectCache.set(fetcher, cache);
  }
  return cache;
};

const resolveProjectId = async (
  accessToken: string,
  knownProjectId: string | undefined,
  fetcher: Fetch,
): Promise<string | undefined> => {
  if (knownProjectId) {
    return knownProjectId;
  }
  const cache = projectCacheFor(fetcher);
  if (cache.has(accessToken)) {
    return cache.get(accessToken);
  }
  const projectId = await fetchAntigravityProjectId(accessToken, fetcher);
  cache.set(accessToken, projectId);
  return projectId;
};

const resolvePoolAccountAuth = async (
  account: AntigravityAccount,
  deps: Pick<QuotaDeps, 'antigravityOAuthClient' | 'fetch'>,
): Promise<{ accessToken: string; projectId?: string } | undefined> => {
  const cache = tokenCacheFor(deps.fetch);
  const now = Date.now();
  const cached = cache.get(account.refreshToken);
  if (cached && cached.expiresAt > now + 60_000) {
    const projectId = await resolveProjectId(
      cached.accessToken,
      account.projectId ?? cached.projectId,
      deps.fetch,
    );
    if (projectId && !cached.projectId) {
      cached.projectId = projectId;
    }
    return { accessToken: cached.accessToken, ...(projectId ? { projectId } : {}) };
  }
  const client = await deps.antigravityOAuthClient?.();
  if (!client) {
    return undefined;
  }
  const refreshed = await refreshGoogleAccessToken(account.refreshToken, client, deps.fetch);
  const projectId = await resolveProjectId(
    refreshed.accessToken,
    account.projectId ?? cached?.projectId,
    deps.fetch,
  );
  cache.set(account.refreshToken, {
    accessToken: refreshed.accessToken,
    expiresAt: refreshed.expiresAt,
    ...(projectId ? { projectId } : {}),
  });
  return { accessToken: refreshed.accessToken, ...(projectId ? { projectId } : {}) };
};

export const antigravityAccountsPath = (
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string => {
  const configDir =
    env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
  return join(configDir, 'antigravity-accounts.json');
};

export const readAntigravityAccount = async (
  modelID: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<AntigravityAccount | undefined> => {
  try {
    const raw = await readFile(antigravityAccountsPath(env, home), 'utf8');
    return parseAntigravityAccounts(raw, modelID);
  } catch {
    return undefined;
  }
};

let cachedOAuthClient: { clientId: string; clientSecret: string } | undefined;

export const readAntigravityOAuthClient = async (
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<{ clientId: string; clientSecret: string } | undefined> => {
  if (env.ANTIGRAVITY_OAUTH_CLIENT_ID && env.ANTIGRAVITY_OAUTH_CLIENT_SECRET) {
    return {
      clientId: env.ANTIGRAVITY_OAUTH_CLIENT_ID,
      clientSecret: env.ANTIGRAVITY_OAUTH_CLIENT_SECRET,
    };
  }
  if (cachedOAuthClient) {
    return cachedOAuthClient;
  }
  const npmCache = join(env.XDG_CACHE_HOME || join(home, '.cache'), 'opencode', 'npm');
  try {
    const pkgDirs = (await readdir(npmCache))
      .filter((name) => name.startsWith('opencode-antigravity-auth@'))
      .sort()
      .reverse();
    for (const pkgDir of pkgDirs) {
      const installs = (await readdir(join(npmCache, pkgDir))).sort().reverse();
      for (const install of installs) {
        const constantsPath = join(
          npmCache,
          pkgDir,
          install,
          'node_modules',
          'opencode-antigravity-auth',
          'dist',
          'src',
          'constants.js',
        );
        try {
          const text = await readFile(constantsPath, 'utf8');
          const clientId = /ANTIGRAVITY_CLIENT_ID\s*=\s*["']([^"']+)["']/.exec(text)?.[1];
          const clientSecret = /ANTIGRAVITY_CLIENT_SECRET\s*=\s*["']([^"']+)["']/.exec(text)?.[1];
          if (clientId && clientSecret) {
            cachedOAuthClient = { clientId, clientSecret };
            return cachedOAuthClient;
          }
        } catch {
          // Try next cached installation.
        }
      }
    }
  } catch {
    // OpenCode npm cache absent or unreadable.
  }
  return undefined;
};

const poolFetch: Fetch = (url, init) => fetch(url, init);

/**
 * Fallback Antigravity quota reader for the TUI using opencode-antigravity-auth's
 * account pool directly when the background service hasn't restarted yet.
 */
export async function antigravityPoolQuota(modelID: string): Promise<Quota> {
  try {
    const account = await readAntigravityAccount(modelID);
    if (!account) {
      return { status: 'unsupported', hint: 'Antigravity OAuth' };
    }
    const auth = await resolvePoolAccountAuth(account, {
      antigravityOAuthClient: () => readAntigravityOAuthClient(),
      fetch: poolFetch,
    });
    if (!auth) {
      return { status: 'unsupported', hint: 'Antigravity OAuth' };
    }
    return {
      status: 'ok',
      meters: await fetchAntigravityQuota(auth.accessToken, poolFetch, {
        modelID,
        projectId: auth.projectId,
      }),
    };
  } catch (error) {
    return errorQuota(error);
  }
}

/**
 * Resolve the quota of one provider from the credential it authenticates with.
 * `modelID` matters only where one provider serves several quota sources
 * (`google` serves Antigravity models next to native Gemini ones).
 */
export async function lookupQuota(
  providerID: string,
  deps: QuotaDeps,
  modelID?: string,
): Promise<Quota> {
  try {
    if (providerID === 'claude-agent') {
      return await claudeAgentQuota(deps);
    }

    const antigravity =
      providerID === 'google' && modelID !== undefined && isAntigravityModel(modelID);
    const integrationID = await deps.integrationOf(providerID);
    const credential = integrationID ? await deps.credentialOf(integrationID) : undefined;

    if (antigravity) {
      if (credential?.type === 'oauth') {
        if (credential.expires !== undefined && credential.expires < Date.now()) {
          return { status: 'error', message: `${integrationID} sign-in expired` };
        }
        const parts = credential.refresh
          ? parseAntigravityRefreshParts(credential.refresh)
          : undefined;
        const projectId = await resolveProjectId(credential.access, parts?.projectId, deps.fetch);
        return {
          status: 'ok',
          meters: await fetchAntigravityQuota(credential.access, deps.fetch, {
            modelID,
            projectId,
          }),
        };
      }
      const account = await deps.antigravityAccount?.(modelID);
      if (account) {
        const auth = await resolvePoolAccountAuth(account, deps);
        if (auth) {
          return {
            status: 'ok',
            meters: await fetchAntigravityQuota(auth.accessToken, deps.fetch, {
              modelID,
              projectId: auth.projectId,
            }),
          };
        }
      }
      return { status: 'unsupported', hint: 'Antigravity OAuth' };
    }

    if (!integrationID || !credential) {
      return { status: 'unsupported' };
    }
    // An API key has no quota; Anthropic still reports per-minute rate limits
    // on every response, captured by the http.response hook below.
    // The Go endpoint takes the same key the provider authenticates with.
    if (integrationID === 'opencode-go') {
      const token =
        credential.type === 'key'
          ? credential.key
          : credential.type === 'oauth'
            ? credential.access
            : undefined;
      if (!token) {
        return { status: 'unsupported' };
      }
      return { status: 'ok', meters: await fetchGoUsage(token, deps.fetch) };
    }
    if (credential.type !== 'oauth') {
      if (integrationID !== 'anthropic') {
        return { status: 'unsupported', hint: 'API key' };
      }
      const meters = deps.rateLimits(providerID);
      if (!meters?.length) {
        return { status: 'unsupported', hint: 'no requests yet' };
      }
      return { status: 'ok', meters: expireMeters(meters, Date.now()) };
    }
    if (credential.expires !== undefined && credential.expires < Date.now()) {
      return { status: 'error', message: `${integrationID} sign-in expired` };
    }

    if (integrationID === 'anthropic') {
      return { status: 'ok', meters: await fetchAnthropicUsage(credential.access, deps.fetch) };
    }
    return { status: 'unsupported' };
  } catch (error) {
    return errorQuota(error);
  }
}

/** Claude Code stores its login in the macOS Keychain under this service. */
export const readClaudeCodeKeychain = (): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFile(
      '/usr/bin/security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      { timeout: 5_000 },
      (error, stdout) => resolve(error ? undefined : stdout.trim() || undefined),
    );
  });

export const serverPlugin: Plugin.Plugin = {
  id: 'opencode.model-profiles',
  async setup(context) {
    const rateLimits = new Map<string, Meter[]>();
    const responses = await context.session.hook(
      'http.response',
      (input) => {
        const meters = parseAnthropicRateLimits(input.response.headers);
        if (meters.length > 0) {
          rateLimits.set(input.model.providerID, meters);
        }
      },
      { providerID: 'anthropic' },
    );

    const deps: QuotaDeps = {
      integrationOf: async (providerID) => {
        try {
          return (await context.provider.get({ providerID })).data.integrationID;
        } catch {
          return undefined;
        }
      },
      credentialOf: async (integrationID) => {
        const connection = await context.integration.connection.active(integrationID);
        if (!connection) {
          return undefined;
        }
        return (await context.integration.connection.resolve(connection)) as Credential | undefined;
      },
      claudeCodeCredentials: readClaudeCodeKeychain,
      antigravityAccount: (modelID) => readAntigravityAccount(modelID),
      antigravityOAuthClient: () => readAntigravityOAuthClient(),
      rateLimits: (providerID) => rateLimits.get(providerID),
      fetch: (url, init) => fetch(url, init),
    };

    const registration = await context.rpc.register(ModelProfilesRpc, {
      quota: async (input) => {
        const { providerID, modelID } = input as { providerID: string; modelID?: string };
        return lookupQuota(providerID, deps, modelID);
      },
    });
    return async () => {
      await registration.dispose();
      await responses.dispose();
    };
  },
};
