import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import serverEntry from '../index.js';
import {
  ANTIGRAVITY_LOAD_CODE_ASSIST_URL,
  ANTIGRAVITY_QUOTA_SUMMARY_URL,
  ANTIGRAVITY_USAGE_URL,
  GOOGLE_OAUTH_TOKEN_URL,
} from '../src/quota.js';
import { ModelProfilesRpc } from '../src/rpc.js';
import {
  CLAUDE_USAGE_BACKOFF,
  CLAUDE_USAGE_TTL,
  cachedClaudeAgentQuota,
  lookupQuota,
  serverPlugin,
  type ClaudeUsageCacheDeps,
  type QuotaDeps,
} from '../src/server.js';

const USAGE = { five_hour: { utilization: 20 }, seven_day: { utilization: 50 } };

function deps(overrides: Partial<QuotaDeps> = {}) {
  const urls: string[] = [];
  const value: QuotaDeps = {
    integrationOf: async (providerID) => providerID,
    credentialOf: async () => ({ type: 'oauth', access: 'tok' }),
    claudeCodeCredentials: async () =>
      JSON.stringify({ claudeAiOauth: { accessToken: 'cc', subscriptionType: 'max' } }),
    rateLimits: () => undefined,
    fetch: async (url) => {
      urls.push(url);
      return new Response(JSON.stringify(USAGE));
    },
    ...overrides,
  };
  return { value, urls };
}

describe('lookupQuota', () => {
  test("claude-agent uses Claude Code's login", async () => {
    const { value, urls } = deps();
    expect(await lookupQuota('claude-agent', value)).toEqual({
      status: 'ok',
      meters: [
        { label: '5h', percent: 20 },
        { label: '7d', percent: 50 },
      ],
    });
    expect(urls).toEqual(['https://api.anthropic.com/api/oauth/usage']);
  });

  test('claude-agent on Ultra has no five-hour meter', async () => {
    const { value } = deps({
      claudeCodeCredentials: async () =>
        JSON.stringify({ claudeAiOauth: { accessToken: 'cc', subscriptionType: 'ultra' } }),
    });
    expect(await lookupQuota('claude-agent', value)).toEqual({
      status: 'ok',
      meters: [{ label: '7d', percent: 50 }],
    });
  });

  test('claude-agent without a Claude Code login is an error', async () => {
    const { value } = deps({ claudeCodeCredentials: async () => undefined });
    expect(await lookupQuota('claude-agent', value)).toEqual({
      status: 'error',
      message: 'Claude Code is not signed in',
    });
  });

  test('opencode-go without a key or token is unsupported', async () => {
    const { value, urls } = deps({ credentialOf: async () => ({ type: 'external' }) });
    expect(await lookupQuota('opencode-go', value)).toEqual({ status: 'unsupported' });
    expect(urls).toEqual([]);
  });

  test('opencode-go signed in with OAuth uses its access token', async () => {
    const seen: string[] = [];
    const { value } = deps({
      fetch: async (_url, init) => {
        seen.push(new Headers(init?.headers).get('authorization') ?? '');
        return new Response(JSON.stringify({ usage: {} }));
      },
    });
    expect((await lookupQuota('opencode-go', value)).status).toBe('ok');
    expect(seen).toEqual(['Bearer tok']);
  });

  test('opencode-go reads Go usage with its API key', async () => {
    const seen: string[] = [];
    const { value } = deps({
      credentialOf: async () => ({ type: 'key', key: 'go-key' }),
      fetch: async (url, init) => {
        seen.push(`${url} ${new Headers(init?.headers).get('authorization')}`);
        return new Response(
          JSON.stringify({ usage: { weekly: { status: 'rate-limited', percent: 100 } } }),
        );
      },
    });
    expect(await lookupQuota('opencode-go', value)).toEqual({
      status: 'ok',
      meters: [{ label: 'wk', percent: 100, limited: true }],
    });
    expect(seen).toEqual(['https://opencode.ai/zen/go/v1/usage Bearer go-key']);
  });

  test('an Anthropic OAuth credential reads subscription usage', async () => {
    const { value, urls } = deps();
    expect((await lookupQuota('anthropic', value)).status).toBe('ok');
    expect(urls).toEqual(['https://api.anthropic.com/api/oauth/usage']);
  });

  test('an expired Anthropic sign-in is an error, without a request', async () => {
    const { value, urls } = deps({
      credentialOf: async () => ({ type: 'oauth', access: 'tok', expires: Date.now() - 1 }),
    });
    expect(await lookupQuota('anthropic', value)).toEqual({
      status: 'error',
      message: 'anthropic sign-in expired',
    });
    expect(urls).toEqual([]);
  });

  test('an Anthropic API key reports the latest rate limits, expiring passed windows', async () => {
    const future = Date.now() + 60_000;
    const { value, urls } = deps({
      credentialOf: async () => ({ type: 'key', key: 'k' }),
      rateLimits: (providerID) =>
        providerID === 'anthropic'
          ? [
              { label: 'req', percent: 10, resetsAt: future },
              { label: 'in', percent: 90, resetsAt: Date.now() - 1, limited: true },
            ]
          : undefined,
    });
    expect(await lookupQuota('anthropic', value)).toEqual({
      status: 'ok',
      meters: [
        { label: 'req', percent: 10, resetsAt: future },
        { label: 'in', percent: 0 },
      ],
    });
    expect(urls).toEqual([]);
  });

  test('an API key without data says why', async () => {
    const { value } = deps({ credentialOf: async () => ({ type: 'key', key: 'k' }) });
    expect(await lookupQuota('anthropic', value)).toEqual({
      status: 'unsupported',
      hint: 'no requests yet',
    });
    expect(await lookupQuota('openai', value)).toEqual({ status: 'unsupported', hint: 'API key' });
  });

  test('missing credentials and other integrations are unsupported', async () => {
    const none = deps({ credentialOf: async () => undefined });
    expect(await lookupQuota('anthropic', none.value)).toEqual({ status: 'unsupported' });

    const noIntegration = deps({ integrationOf: async () => undefined });
    expect(await lookupQuota('custom', noIntegration.value)).toEqual({ status: 'unsupported' });

    const openai = deps();
    expect(await lookupQuota('openai', openai.value)).toEqual({ status: 'unsupported' });
    expect(openai.urls).toEqual([]);
  });

  test('a failed request becomes an error quota instead of throwing', async () => {
    const { value } = deps({ fetch: async () => new Response('', { status: 500 }) });
    expect(await lookupQuota('claude-agent', value)).toEqual({
      status: 'error',
      message: 'Anthropic usage: HTTP 500',
    });
    expect(await lookupQuota('anthropic', value)).toEqual({
      status: 'error',
      message: 'Anthropic usage: HTTP 500',
    });
  });

  const ANTIGRAVITY_USAGE = {
    models: {
      'claude-sonnet-4-5': { quotaInfo: { remainingFraction: 0.5 } },
      'gemini-3-pro': { quotaInfo: { remainingFraction: 1 } },
      'gemini-3-flash': { quotaInfo: { remainingFraction: 0.25 } },
    },
  };

  const ANTIGRAVITY_SUMMARY = {
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9 },
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.75 },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { bucketId: '3p-5h', window: '5h', remainingFraction: 0.5 },
          { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.8 },
        ],
      },
    ],
  };

  test('an Antigravity model reads 5h and 7d from summary with the Google OAuth token', async () => {
    const seen: string[] = [];
    const { value } = deps({
      fetch: async (url, init) => {
        seen.push(`${init?.method} ${url} ${new Headers(init?.headers).get('authorization')}`);
        if (url === ANTIGRAVITY_LOAD_CODE_ASSIST_URL) {
          return new Response(JSON.stringify({ cloudaicompanionProject: 'proj-1' }));
        }
        return new Response(JSON.stringify(ANTIGRAVITY_SUMMARY));
      },
    });
    expect(await lookupQuota('google', value, 'antigravity-claude-sonnet-4-5')).toEqual({
      status: 'ok',
      meters: [
        { label: '5h', percent: 50 },
        { label: '7d', percent: 19.999999999999996 },
      ],
    });
    expect(seen).toEqual([
      `POST ${ANTIGRAVITY_LOAD_CODE_ASSIST_URL} Bearer tok`,
      `POST ${ANTIGRAVITY_QUOTA_SUMMARY_URL} Bearer tok`,
    ]);
  });

  test('an Antigravity model falls back to fetchAvailableModels when summary fails', async () => {
    const seen: string[] = [];
    const { value } = deps({
      fetch: async (url) => {
        seen.push(url);
        if (url === ANTIGRAVITY_QUOTA_SUMMARY_URL) {
          return new Response('', { status: 404 });
        }
        return new Response(JSON.stringify(ANTIGRAVITY_USAGE));
      },
    });
    expect(await lookupQuota('google', value, 'antigravity-claude-sonnet-4-5')).toEqual({
      status: 'ok',
      meters: [{ label: '5h', percent: 50 }],
    });
    expect(seen).toEqual([
      ANTIGRAVITY_LOAD_CODE_ASSIST_URL,
      ANTIGRAVITY_QUOTA_SUMMARY_URL,
      ANTIGRAVITY_USAGE_URL,
    ]);
  });

  test('an Antigravity model falls back to the antigravity-accounts pool when Google has no native connection', async () => {
    let tokenRequests = 0;
    const { value } = deps({
      credentialOf: async () => undefined,
      antigravityAccount: async () => ({ refreshToken: 'rt-pool', projectId: 'proj-pool' }),
      antigravityOAuthClient: async () => ({ clientId: 'cid', clientSecret: 'csec' }),
      fetch: async (url, init) => {
        if (url === GOOGLE_OAUTH_TOKEN_URL) {
          tokenRequests += 1;
          return new Response(JSON.stringify({ access_token: 'pool-access', expires_in: 3600 }));
        }
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer pool-access');
        expect(init?.body).toBe('{"project":"proj-pool"}');
        return new Response(JSON.stringify(ANTIGRAVITY_SUMMARY));
      },
    });
    expect(await lookupQuota('google', value, 'antigravity-gemini-4-neon')).toEqual({
      status: 'ok',
      meters: [
        { label: '5h', percent: 9.999999999999998 },
        { label: '7d', percent: 25 },
      ],
    });
    // Cached access token is reused on subsequent lookups.
    await lookupQuota('google', value, 'antigravity-claude-opus-5-5');
    expect(tokenRequests).toBe(1);
  });

  test('a native Google model does not ask Antigravity', async () => {
    const { value, urls } = deps();
    expect(await lookupQuota('google', value, 'gemini-2.5-pro')).toEqual({ status: 'unsupported' });
    expect(await lookupQuota('google', value)).toEqual({ status: 'unsupported' });
    // Only the google provider serves Antigravity models.
    expect(await lookupQuota('other', value, 'antigravity-claude')).toEqual({
      status: 'unsupported',
    });
    expect(urls).toEqual([]);
  });

  test('an Antigravity model without an OAuth credential says it needs one', async () => {
    const { value, urls } = deps({ credentialOf: async () => ({ type: 'key', key: 'k' }) });
    expect(await lookupQuota('google', value, 'antigravity-gemini-3-pro')).toEqual({
      status: 'unsupported',
      hint: 'Antigravity OAuth',
    });
    expect(await lookupQuota('google', value, 'gemini-2.5-pro')).toEqual({
      status: 'unsupported',
      hint: 'API key',
    });
    expect(urls).toEqual([]);
  });

  test('an expired Antigravity sign-in is an error, without a request', async () => {
    const { value, urls } = deps({
      credentialOf: async () => ({ type: 'oauth', access: 'tok', expires: Date.now() - 1 }),
    });
    expect(await lookupQuota('google', value, 'antigravity-gemini-3-pro')).toEqual({
      status: 'error',
      message: 'google sign-in expired',
    });
    expect(urls).toEqual([]);
  });

  test('a failed Antigravity request becomes an error quota', async () => {
    const { value } = deps({ fetch: async () => new Response('', { status: 401 }) });
    expect(await lookupQuota('google', value, 'antigravity-gemini-3-flash')).toEqual({
      status: 'error',
      message: 'Antigravity usage: HTTP 401',
    });
  });

  test('a failing credential lookup becomes an error quota', async () => {
    const { value } = deps({
      credentialOf: async () => {
        throw 'keychain locked';
      },
    });
    expect(await lookupQuota('anthropic', value)).toEqual({
      status: 'error',
      message: 'keychain locked',
    });
  });
});

describe('cachedClaudeAgentQuota', () => {
  const LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: 'cc', subscriptionType: 'ultra' } });

  function cached(status: number, start = 1_000_000) {
    const state = { file: undefined as string | undefined, now: start, requests: 0, status };
    const value: ClaudeUsageCacheDeps = {
      claudeCodeCredentials: async () => LOGIN,
      fetch: async () => {
        state.requests += 1;
        return state.status === 200
          ? new Response(JSON.stringify({ seven_day: { utilization: 7 } }))
          : new Response('', { status: state.status });
      },
      readCache: async () => state.file,
      writeCache: async (text) => void (state.file = text),
      now: () => state.now,
    };
    return { state, value };
  }

  const OK = { status: 'ok' as const, meters: [{ label: '7d', percent: 7 }] };

  test('serves one request per TTL', async () => {
    const { state, value } = cached(200);
    expect(await cachedClaudeAgentQuota(value)).toEqual(OK);
    state.now += CLAUDE_USAGE_TTL - 1;
    expect(await cachedClaudeAgentQuota(value)).toEqual(OK);
    expect(state.requests).toBe(1);
    state.now += 1;
    await cachedClaudeAgentQuota(value);
    expect(state.requests).toBe(2);
  });

  test('a 429 backs off and keeps the last meters', async () => {
    const { state, value } = cached(200);
    await cachedClaudeAgentQuota(value);
    state.status = 429;
    state.now += CLAUDE_USAGE_TTL;
    expect(await cachedClaudeAgentQuota(value)).toEqual(OK);
    state.now += CLAUDE_USAGE_BACKOFF - 1;
    expect(await cachedClaudeAgentQuota(value)).toEqual(OK);
    expect(state.requests).toBe(2);
    state.status = 200;
    state.now += 1;
    await cachedClaudeAgentQuota(value);
    expect(state.requests).toBe(3);
  });

  test('a 429 with nothing cached says so; other errors pass through', async () => {
    const limited = cached(429);
    expect(await cachedClaudeAgentQuota(limited.value)).toEqual({
      status: 'unsupported',
      hint: 'rate limited',
    });
    const failing = cached(500);
    expect(await cachedClaudeAgentQuota(failing.value)).toEqual({
      status: 'error',
      message: 'Anthropic usage: HTTP 500',
    });
  });

  test('an unreadable cache file is ignored', async () => {
    const { state, value } = cached(200);
    state.file = 'not json';
    expect(await cachedClaudeAgentQuota(value)).toEqual(OK);
  });
});

describe('serverPlugin', () => {
  type Handler = (input: { model: { providerID: string }; response: { headers: Headers } }) => void;

  let configDir = '';
  const prevConfigDir = process.env.OPENCODE_CONFIG_DIR;

  beforeAll(() => {
    configDir = mkdtempSync(join(tmpdir(), 'model-profiles-server-'));
    process.env.OPENCODE_CONFIG_DIR = configDir;
  });

  afterAll(() => {
    if (prevConfigDir === undefined) {
      delete process.env.OPENCODE_CONFIG_DIR;
    } else {
      process.env.OPENCODE_CONFIG_DIR = prevConfigDir;
    }
    rmSync(configDir, { recursive: true, force: true });
  });

  function makeContext(
    connection: unknown = { id: 'conn' },
    credential: unknown = { type: 'key', key: 'k' },
  ) {
    const state = {
      hook: undefined as { name: string; handler: Handler; filter: unknown } | undefined,
      rpc: undefined as
        | { definition: unknown; quota: (input: unknown) => Promise<unknown> }
        | undefined,
      disposed: [] as string[],
    };
    const context = {
      session: {
        hook: async (name: string, handler: Handler, filter: unknown) => {
          state.hook = { name, handler, filter };
          return { dispose: async () => void state.disposed.push('hook') };
        },
      },
      provider: {
        get: async ({ providerID }: { providerID: string }) => {
          if (providerID === 'missing') {
            throw new Error('not found');
          }
          return { data: { integrationID: providerID } };
        },
      },
      integration: {
        connection: {
          active: async () => connection,
          resolve: async () => credential,
        },
      },
      rpc: {
        register: async (
          definition: unknown,
          handlers: { quota: (input: unknown) => Promise<unknown> },
        ) => {
          state.rpc = { definition, quota: handlers.quota };
          return { dispose: async () => void state.disposed.push('rpc') };
        },
      },
    };
    return { context, state };
  }

  test('the package entry is the server plugin', () => {
    expect(serverEntry).toBe(serverPlugin);
    expect(ModelProfilesRpc.id).toBe('model-profiles');
  });

  test('serves quota over the RPC from the rate limits of Anthropic responses', async () => {
    const { context, state } = makeContext();
    const cleanup = (await serverPlugin.setup(context as never)) as () => Promise<void>;

    expect(state.rpc?.definition).toBe(ModelProfilesRpc);
    expect(state.hook?.name).toBe('http.response');
    expect(state.hook?.filter).toEqual({ providerID: 'anthropic' });
    expect(await state.rpc!.quota({ providerID: 'anthropic' })).toEqual({
      status: 'unsupported',
      hint: 'no requests yet',
    });

    // A response without rate-limit headers keeps nothing.
    state.hook!.handler({
      model: { providerID: 'anthropic' },
      response: { headers: new Headers() },
    });
    expect(await state.rpc!.quota({ providerID: 'anthropic' })).toEqual({
      status: 'unsupported',
      hint: 'no requests yet',
    });

    state.hook!.handler({
      model: { providerID: 'anthropic' },
      response: {
        headers: new Headers({
          'anthropic-ratelimit-requests-limit': '50',
          'anthropic-ratelimit-requests-remaining': '40',
        }),
      },
    });
    expect(await state.rpc!.quota({ providerID: 'anthropic' })).toEqual({
      status: 'ok',
      meters: [{ label: 'req', percent: 20 }],
    });

    await cleanup();
    expect(state.disposed).toEqual(['rpc', 'hook']);
  });

  test('the RPC passes the model on, so Antigravity models get their own answer', async () => {
    // The OAuth credential is expired, so the lookup stops before any request.
    const { context, state } = makeContext(undefined, {
      type: 'oauth',
      access: 'tok',
      expires: Date.now() - 1,
    });
    await serverPlugin.setup(context as never);
    expect(
      await state.rpc!.quota({ providerID: 'google', modelID: 'antigravity-claude-sonnet-4-5' }),
    ).toEqual({ status: 'error', message: 'google sign-in expired' });

    const apiKey = makeContext();
    await serverPlugin.setup(apiKey.context as never);
    expect(
      await apiKey.state.rpc!.quota({ providerID: 'google', modelID: 'antigravity-gemini-3-pro' }),
    ).toEqual({ status: 'unsupported', hint: 'Antigravity OAuth' });
    expect(
      await apiKey.state.rpc!.quota({ providerID: 'google', modelID: 'gemini-2.5-pro' }),
    ).toEqual({ status: 'unsupported', hint: 'API key' });
  });

  test('an unknown provider or no active connection is unsupported', async () => {
    const { context, state } = makeContext();
    await serverPlugin.setup(context as never);
    expect(await state.rpc!.quota({ providerID: 'missing' })).toEqual({ status: 'unsupported' });

    const disconnected = makeContext(null);
    await serverPlugin.setup(disconnected.context as never);
    expect(await disconnected.state.rpc!.quota({ providerID: 'anthropic' })).toEqual({
      status: 'unsupported',
    });

    // Ensure an invalid antigravity-accounts.json file doesn't throw or bypass unsupported.
    writeFileSync(join(configDir, 'antigravity-accounts.json'), '{}');
    expect(
      await disconnected.state.rpc!.quota({
        providerID: 'google',
        modelID: 'antigravity-gemini-4-neon',
      }),
    ).toEqual({ status: 'unsupported', hint: 'Antigravity OAuth' });
  });
});
