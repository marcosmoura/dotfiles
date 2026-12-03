import { describe, expect, test } from 'bun:test';

import serverEntry from '../index.js';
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

  test('an unknown provider or no active connection is unsupported', async () => {
    const { context, state } = makeContext();
    await serverPlugin.setup(context as never);
    expect(await state.rpc!.quota({ providerID: 'missing' })).toEqual({ status: 'unsupported' });

    const disconnected = makeContext(null);
    await serverPlugin.setup(disconnected.context as never);
    expect(await disconnected.state.rpc!.quota({ providerID: 'anthropic' })).toEqual({
      status: 'unsupported',
    });
  });
});
