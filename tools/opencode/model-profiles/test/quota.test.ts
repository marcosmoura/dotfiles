import { describe, expect, test } from 'bun:test';

import {
  claudeCodeLogin,
  ANTHROPIC_COST_URL,
  ANTIGRAVITY_LOAD_CODE_ASSIST_URL,
  ANTIGRAVITY_QUOTA_SUMMARY_URL,
  ANTIGRAVITY_USAGE_URL,
  ANTIGRAVITY_USER_AGENT,
  GOOGLE_OAUTH_TOKEN_URL,
  antigravityPool,
  fetchAntigravityProjectId,
  fetchAntigravityQuota,
  fetchAntigravityUsage,
  isAntigravityModel,
  parseAntigravityAccounts,
  parseAntigravityQuotaSummary,
  parseAntigravityRefreshParts,
  parseAntigravityUsage,
  parseLoadCodeAssistProject,
  refreshGoogleAccessToken,
  expireMeters,
  fetchAnthropicMonthSpend,
  fetchAnthropicUsage,
  formatDuration,
  formatSpend,
  fetchGoUsage,
  formatMeter,
  GO_USAGE_URL,
  nextReset,
  openCodeQuota,
  parseAnthropicCost,
  parseGoUsage,
  parseAnthropicRateLimits,
  parseAnthropicUsage,
  severity,
  type Fetch,
} from '../src/quota.js';

const respond =
  (body: unknown, status = 200, calls: Array<{ url: string; init?: RequestInit }> = []): Fetch =>
  async (url, init) => {
    calls.push({ url, ...(init ? { init } : {}) });
    return new Response(JSON.stringify(body), { status });
  };

describe('Anthropic cost report', () => {
  const bucket = (...amounts: Array<[string, string]>) => ({
    starting_at: '2026-11-01T00:00:00Z',
    ending_at: '2026-11-02T00:00:00Z',
    results: amounts.map(([amount, currency]) => ({ amount, currency })),
  });

  test('sums USD cents into dollars and reads the next page', () => {
    expect(
      parseAnthropicCost({
        data: [bucket(['123.45', 'USD'], ['50', 'EUR']), bucket(), bucket(['1000', 'USD'])],
        has_more: true,
        next_page: 'page_2',
      }),
    ).toEqual({ dollars: 11.2345, nextPage: 'page_2' });
    expect(parseAnthropicCost({ data: [], has_more: false, next_page: null })).toEqual({
      dollars: 0,
    });
    expect(() => parseAnthropicCost({})).toThrow('unexpected cost response');
  });

  test('fetches every page since the start of the month with the Admin key', async () => {
    const urls: string[] = [];
    const pages = [
      { data: [bucket(['250', 'USD'])], has_more: true, next_page: 'p2' },
      { data: [bucket(['100', 'USD'])], has_more: false, next_page: null },
    ];
    const fetcher: Fetch = async (url, init) => {
      urls.push(url);
      expect(new Headers(init?.headers).get('x-api-key')).toBe('sk-ant-admin-x');
      return new Response(JSON.stringify(pages[urls.length - 1]));
    };
    const now = Date.parse('2026-11-28T12:34:56Z');
    expect(await fetchAnthropicMonthSpend('sk-ant-admin-x', fetcher, now)).toBe(3.5);
    const first = new URL(urls[0]!);
    expect(`${first.origin}${first.pathname}`).toBe(ANTHROPIC_COST_URL);
    expect(first.searchParams.get('starting_at')).toBe('2026-11-01T00:00:00Z');
    expect(first.searchParams.get('page')).toBeNull();
    expect(new URL(urls[1]!).searchParams.get('page')).toBe('p2');
  });

  test('reports HTTP failures', async () => {
    await expect(fetchAnthropicMonthSpend('k', respond({}, 401), 0)).rejects.toThrow(
      'Anthropic cost report: HTTP 401',
    );
  });

  test('formats dollars', () => {
    expect(formatSpend(11.2345)).toBe('$11.23');
    expect(formatSpend(0)).toBe('$0.00');
  });
});

describe('Anthropic usage', () => {
  test('reads the five-hour and seven-day windows', () => {
    const meters = parseAnthropicUsage({
      five_hour: { utilization: 23.4, resets_at: '2026-11-28T15:00:00Z' },
      seven_day: { utilization: 100, resets_at: '2026-12-01T00:00:00Z' },
      seven_day_opus: null,
    });
    expect(meters).toEqual([
      { label: '5h', percent: 23.4, resetsAt: Date.parse('2026-11-28T15:00:00Z') },
      {
        label: '7d',
        percent: 100,
        resetsAt: Date.parse('2026-12-01T00:00:00Z'),
        limited: true,
      },
    ]);
  });

  test('a null window is unused, a missing one is skipped, a non-object body is rejected', () => {
    expect(parseAnthropicUsage({ five_hour: null })).toEqual([{ label: '5h', percent: 0 }]);
    expect(parseAnthropicUsage({})).toEqual([]);
    expect(() => parseAnthropicUsage('nope')).toThrow();
  });

  test('sends the OAuth token with the OAuth beta header', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    await fetchAnthropicUsage('tok', respond({ five_hour: { utilization: 1 } }, 200, calls));
    const headers = calls[0]!.init!.headers as Record<string, string>;
    expect(calls[0]!.url).toBe('https://api.anthropic.com/api/oauth/usage');
    expect(headers.authorization).toBe('Bearer tok');
    expect(headers['anthropic-beta']).toBe('oauth-2025-04-20');
    expect(headers['user-agent']).toBe('claude-code/2.1.0');
  });

  test('fails on an HTTP error', async () => {
    await expect(fetchAnthropicUsage('tok', respond({}, 401))).rejects.toThrow('HTTP 401');
  });

  test("reads Claude Code's token and whether it is Ultra", () => {
    const login = (oauth: Record<string, unknown>) =>
      claudeCodeLogin(JSON.stringify({ claudeAiOauth: { accessToken: 'a', ...oauth } }));
    expect(login({ subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' })).toEqual({
      token: 'a',
      ultra: false,
    });
    // Max 20x is Ultra.
    expect(login({ subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' })).toEqual({
      token: 'a',
      ultra: true,
    });
    expect(login({ subscriptionType: 'pro' })).toEqual({ token: 'a', ultra: false });
    expect(login({ subscriptionType: 'ultra' })).toEqual({ token: 'a', ultra: true });
    expect(login({})).toEqual({ token: 'a', ultra: false });
    expect(claudeCodeLogin('{}')).toBeUndefined();
    expect(claudeCodeLogin('not json')).toBeUndefined();
  });

  test('Ultra leaves out the five-hour window', () => {
    expect(
      parseAnthropicUsage({ five_hour: null, seven_day: { utilization: 5 } }, { fiveHour: false }),
    ).toEqual([{ label: '7d', percent: 5 }]);
  });
});

describe('Anthropic rate limits', () => {
  test('reads requests, input and output tokens from the headers', () => {
    const headers = new Headers({
      'anthropic-ratelimit-requests-limit': '50',
      'anthropic-ratelimit-requests-remaining': '45',
      'anthropic-ratelimit-requests-reset': '2026-11-28T12:00:30Z',
      'anthropic-ratelimit-input-tokens-limit': '1000',
      'anthropic-ratelimit-input-tokens-remaining': '0',
      'anthropic-ratelimit-output-tokens-limit': '400',
    });
    expect(parseAnthropicRateLimits(headers)).toEqual([
      { label: 'req', percent: 10, resetsAt: Date.parse('2026-11-28T12:00:30Z') },
      { label: 'in', percent: 100, limited: true },
    ]);
  });

  test('a response without rate-limit headers yields nothing', () => {
    expect(parseAnthropicRateLimits(new Headers())).toEqual([]);
  });

  test('a window past its reset is empty again', () => {
    expect(
      expireMeters(
        [
          { label: 'req', percent: 80, resetsAt: 5, limited: true },
          { label: 'in', percent: 20, resetsAt: 50 },
          { label: 'out', percent: 30 },
        ],
        10,
      ),
    ).toEqual([
      { label: 'req', percent: 0 },
      { label: 'in', percent: 20, resetsAt: 50 },
      { label: 'out', percent: 30 },
    ]);
  });
});

describe('OpenCode Go usage', () => {
  test('maps the three windows, flagging a rate-limited one', () => {
    const body = {
      usage: {
        rolling: { status: 'ok', percent: 10, resetsAt: '2027-01-01T00:00:00Z' },
        weekly: { status: 'rate-limited', percent: 100, resetsAt: 1_800_000_000 },
        monthly: { status: 'ok', percent: 50, resetsAt: 1_800_000_000_000 },
      },
    };
    expect(parseGoUsage(body)).toEqual([
      { label: '5h', percent: 10, resetsAt: Date.parse('2027-01-01T00:00:00Z') },
      { label: 'wk', percent: 100, resetsAt: 1_800_000_000_000, limited: true },
      { label: 'mo', percent: 50, resetsAt: 1_800_000_000_000 },
    ]);
  });

  test('skips malformed windows and rejects a body without usage', () => {
    expect(parseGoUsage({ usage: { rolling: { percent: 'x' }, weekly: null } })).toEqual([]);
    expect(() => parseGoUsage({})).toThrow('unexpected Go usage response');
  });

  test('sends the key as a bearer token', async () => {
    let seen: { url: string; auth: string | null } | undefined;
    const meters = await fetchGoUsage('go-key', async (url, init) => {
      seen = { url, auth: new Headers(init?.headers).get('authorization') };
      return new Response(JSON.stringify({ usage: { rolling: { status: 'ok', percent: 3 } } }));
    });
    expect(seen).toEqual({ url: GO_USAGE_URL, auth: 'Bearer go-key' });
    expect(meters).toEqual([{ label: '5h', percent: 3 }]);
    await expect(
      fetchGoUsage('go-key', async () => new Response('', { status: 401 })),
    ).rejects.toThrow('Go usage: HTTP 401');
  });
});

describe('OpenCode usage limits', () => {
  test('uses the budgets that cover a Zen provider', () => {
    const budget = (coverage: 'all' | 'models', providerID: string) => ({
      limit: 20,
      spent: 5,
      coverage,
      models: [{ providerID }],
      resetsAt: 1_800_000_000_000,
    });
    expect(openCodeQuota('opencode', { budgets: [budget('models', 'opencode')] })).toEqual({
      status: 'ok',
      meters: [{ label: '$20', percent: 25, resetsAt: 1_800_000_000_000 }],
    });
    expect(openCodeQuota('opencode', { budgets: [budget('models', 'other')] })).toEqual({
      status: 'unsupported',
      hint: 'no budget',
    });
    expect(openCodeQuota('opencode', { budgets: [budget('all', 'other')] }).status).toBe('ok');
  });

  test('says why without workspace data', () => {
    expect(openCodeQuota('opencode', null)).toEqual({
      status: 'unsupported',
      hint: 'sign in to Console',
    });
  });
});

describe('formatting', () => {
  test('durations', () => {
    expect(formatDuration(5 * 60_000)).toBe('5m');
    expect(formatDuration(90 * 60_000)).toBe('1h 30m');
    expect(formatDuration(26 * 3_600_000)).toBe('1d 2h');
    expect(formatDuration(-1)).toBe('0m');
  });

  test('meters', () => {
    expect(formatMeter({ label: '5h', percent: 23.6 })).toBe('5h 24%');
  });

  test('the reset of the most constrained window', () => {
    expect(
      nextReset(
        [
          { label: '5h', percent: 90, resetsAt: 3_600_000 },
          { label: '7d', percent: 40, resetsAt: 7_200_000 },
          { label: 'mo', percent: 95 },
        ],
        0,
      ),
    ).toBe('1h');
    expect(
      nextReset(
        [
          { label: '5h', percent: 90, resetsAt: 3_600_000 },
          { label: 'wk', percent: 100, resetsAt: 90 * 60_000, limited: true },
        ],
        0,
      ),
    ).toBe('1h 30m');
    expect(nextReset([{ label: '5h', percent: 0 }], 0)).toBeUndefined();
    expect(nextReset([{ label: '5h', percent: 10, resetsAt: 5 }], 10)).toBeUndefined();
  });

  test('severity thresholds', () => {
    expect(severity({ label: '', percent: 79 })).toBe('normal');
    expect(severity({ label: '', percent: 80 })).toBe('warning');
    expect(severity({ label: '', percent: 50, limited: true })).toBe('error');
  });
});

describe('Antigravity usage', () => {
  const RESET_A = '2026-12-01T10:00:00Z';
  const RESET_B = '2026-12-01T12:00:00Z';
  const quota = (remainingFraction?: unknown, resetTime?: string) => ({
    quotaInfo: {
      ...(remainingFraction !== undefined ? { remainingFraction } : {}),
      ...(resetTime ? { resetTime } : {}),
    },
  });

  test('recognizes Antigravity model IDs', () => {
    expect(isAntigravityModel('antigravity-claude-sonnet-4-5')).toBe(true);
    expect(isAntigravityModel('gemini-2.5-pro')).toBe(false);
  });

  test('groups models into Claude, Gemini Pro and Gemini Flash, in that order', () => {
    expect(
      parseAntigravityUsage({
        models: {
          'gemini-3-flash': quota(0.75, RESET_A),
          'gemini-3-pro-high': quota(0.5, RESET_B),
          'claude-sonnet-4-5': quota(1),
        },
      }),
    ).toEqual([
      { label: 'Claude', percent: 0 },
      { label: 'Gemini Pro', percent: 50, resetsAt: Date.parse(RESET_B) },
      { label: 'Gemini Flash', percent: 25, resetsAt: Date.parse(RESET_A) },
    ]);
  });

  test('matches on display and model names, case-insensitively', () => {
    expect(
      parseAntigravityUsage({
        models: {
          m1: { displayName: 'Claude Opus', ...quota(0.5) },
          m2: { modelName: 'GEMINI Flash Lite', ...quota(0.25) },
        },
      }),
    ).toEqual([
      { label: 'Claude', percent: 50 },
      { label: 'Gemini Flash', percent: 75 },
    ]);
  });

  test('a group reports its minimum with the reset of that model', () => {
    expect(
      parseAntigravityUsage({
        models: {
          'claude-a': quota(0.5, RESET_A),
          'claude-b': quota(0.25, RESET_B),
          'claude-c': quota(0.75, RESET_A),
        },
      }),
    ).toEqual([{ label: 'Claude', percent: 75, resetsAt: Date.parse(RESET_B) }]);

    // A lower minimum without a reset drops the earlier reset.
    expect(
      parseAntigravityUsage({
        models: { 'claude-a': quota(0.5, RESET_A), 'claude-b': quota(0.25) },
      }),
    ).toEqual([{ label: 'Claude', percent: 75 }]);
  });

  test('an equal minimum keeps the existing reset, or fills a missing one', () => {
    expect(
      parseAntigravityUsage({
        models: { 'claude-a': quota(0.5, RESET_A), 'claude-b': quota(0.5, RESET_B) },
      }),
    ).toEqual([{ label: 'Claude', percent: 50, resetsAt: Date.parse(RESET_A) }]);
    expect(
      parseAntigravityUsage({
        models: {
          'claude-a': quota(0.5),
          'claude-b': quota(0.5, 'not a date'),
          'claude-c': quota(0.5, RESET_B),
        },
      }),
    ).toEqual([{ label: 'Claude', percent: 50, resetsAt: Date.parse(RESET_B) }]);
  });

  test('skips disabled, unrelated and quota-less models', () => {
    expect(
      parseAntigravityUsage({
        models: {
          'claude-off': { disabled: true, ...quota(0) },
          'gpt-oss-120b': quota(0),
          'gemini-3-pro': { displayName: 'Gemini 3 Pro' },
          'chat-1': 'not an object',
          'gemini-3-flash': quota(0.5),
        },
      }),
    ).toEqual([{ label: 'Gemini Flash', percent: 50 }]);
  });

  test('clamps fractions and treats an unreadable one as exhausted', () => {
    expect(
      parseAntigravityUsage({
        models: {
          'claude-a': quota(1.5),
          'gemini-pro': quota('half'),
          'gemini-flash': quota(-0.2),
        },
      }),
    ).toEqual([
      { label: 'Claude', percent: 0 },
      { label: 'Gemini Pro', percent: 100, limited: true },
      { label: 'Gemini Flash', percent: 100, limited: true },
    ]);
    expect(parseAntigravityUsage({ models: { 'claude-a': quota() } })).toEqual([
      { label: 'Claude', percent: 100, limited: true },
    ]);
  });

  test('rejects a malformed envelope; no models is no meters', () => {
    for (const body of [null, [], 'x', {}, { models: [] }, { models: 'x' }]) {
      expect(() => parseAntigravityUsage(body)).toThrow('unexpected Antigravity usage response');
    }
    expect(parseAntigravityUsage({ models: {} })).toEqual([]);
  });

  test("posts an empty JSON body with the token and Antigravity's user agent", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    expect(
      await fetchAntigravityUsage(
        'tok',
        respond({ models: { 'claude-a': quota(0.5) } }, 200, calls),
      ),
    ).toEqual([{ label: 'Claude', percent: 50 }]);
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe(ANTIGRAVITY_USAGE_URL);
    expect(url).toBe('https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe('{}');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer tok');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('user-agent')).toBe(ANTIGRAVITY_USER_AGENT);
    expect(ANTIGRAVITY_USER_AGENT).toBe(
      'antigravity/hub/2.24.0 (aidev_client; os_type=darwin; arch=arm64; cl=1000335682)',
    );
  });

  test('a failed request throws with its status', async () => {
    await expect(fetchAntigravityUsage('tok', respond({}, 403))).rejects.toThrow(
      'Antigravity usage: HTTP 403',
    );
  });

  test('maps Antigravity models to their quota pool', () => {
    expect(antigravityPool('antigravity-gemini-4-neon')).toBe('gemini');
    expect(antigravityPool('antigravity-gemini-3.8-flash')).toBe('gemini');
    expect(antigravityPool('antigravity-claude-opus-5-5')).toBe('3p');
    expect(antigravityPool('antigravity-gpt-oss-120b-medium')).toBe('3p');
  });

  test('parses 5h and 7d windows from retrieveUserQuotaSummary for the selected pool', () => {
    const summary = {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            {
              bucketId: 'gemini-weekly',
              window: 'weekly',
              remainingFraction: 0.8,
              resetTime: RESET_B,
            },
            {
              bucketId: 'gemini-5h',
              window: '5h',
              remainingFraction: 0.4,
              resetTime: RESET_A,
            },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            {
              bucketId: '3p-weekly',
              window: 'weekly',
              remainingFraction: 0.5,
              resetTime: RESET_B,
            },
            {
              bucketId: '3p-5h',
              window: '5h',
              remainingFraction: 1,
            },
          ],
        },
      ],
    };

    expect(parseAntigravityQuotaSummary(summary, 'antigravity-gemini-4-neon')).toEqual([
      { label: '5h', percent: 60, resetsAt: Date.parse(RESET_A) },
      { label: '7d', percent: 19.999999999999996, resetsAt: Date.parse(RESET_B) },
    ]);
    expect(parseAntigravityQuotaSummary(summary, 'antigravity-claude-opus-5-5')).toEqual([
      { label: '5h', percent: 0 },
      { label: '7d', percent: 50, resetsAt: Date.parse(RESET_B) },
    ]);
  });

  test('handles nested quotaSummary, missing fractions with resetTime, and rejects invalid bodies', () => {
    expect(
      parseAntigravityQuotaSummary(
        {
          quotaSummary: {
            groups: [
              {
                displayName: 'Gemini Models',
                buckets: [
                  { bucketId: 'gemini-5h', displayName: 'Five Hour Limit', resetTime: RESET_A },
                  {
                    bucketId: 'gemini-weekly',
                    displayName: 'Weekly Limit',
                    remaining: { remainingFraction: 0.25 },
                    disabled: true,
                  },
                ],
              },
            ],
          },
        },
        'antigravity-gemini-4-hydrogen',
      ),
    ).toEqual([{ label: '5h', percent: 100, resetsAt: Date.parse(RESET_A), limited: true }]);

    for (const bad of [null, [], 'x', {}, { groups: 'bad' }]) {
      expect(() => parseAntigravityQuotaSummary(bad)).toThrow(
        'unexpected Antigravity quota summary',
      );
    }
  });

  test('fetchAntigravityQuota prefers retrieveUserQuotaSummary and falls back to fetchAvailableModels', async () => {
    const summaryCalls: Array<{ url: string; body: string | undefined }> = [];
    const meters = await fetchAntigravityQuota(
      'tok',
      async (url, init) => {
        summaryCalls.push({ url, body: init?.body as string | undefined });
        return new Response(
          JSON.stringify({
            groups: [
              {
                displayName: 'Gemini Models',
                buckets: [
                  { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9 },
                  { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.75 },
                ],
              },
            ],
          }),
        );
      },
      { modelID: 'antigravity-gemini-4-neon', projectId: 'proj-1' },
    );
    expect(meters).toEqual([
      { label: '5h', percent: 9.999999999999998 },
      { label: '7d', percent: 25 },
    ]);
    expect(summaryCalls).toEqual([
      { url: ANTIGRAVITY_QUOTA_SUMMARY_URL, body: '{"project":"proj-1"}' },
    ]);

    const fallbackCalls: string[] = [];
    const fallback = await fetchAntigravityQuota(
      'tok',
      async (url) => {
        fallbackCalls.push(url);
        if (url === ANTIGRAVITY_QUOTA_SUMMARY_URL) {
          return new Response('', { status: 404 });
        }
        return new Response(
          JSON.stringify({
            models: {
              'gemini-3-pro': { quotaInfo: { remainingFraction: 0.5, resetTime: RESET_A } },
            },
          }),
        );
      },
      { modelID: 'antigravity-gemini-4-neon' },
    );
    expect(fallback).toEqual([{ label: '5h', percent: 50, resetsAt: Date.parse(RESET_A) }]);
    expect(fallbackCalls).toEqual([ANTIGRAVITY_QUOTA_SUMMARY_URL, ANTIGRAVITY_USAGE_URL]);
  });

  test('parses antigravity-accounts.json, refresh parts, loadCodeAssist and OAuth refresh', async () => {
    const accountsJson = JSON.stringify({
      version: 4,
      activeIndex: 0,
      activeIndexByFamily: { gemini: 1, claude: 0 },
      accounts: [
        { refreshToken: 'rt-claude', projectId: 'p-claude', enabled: true },
        {
          refreshToken: 'rt-gemini',
          projectId: 'p-raw',
          managedProjectId: 'p-managed',
          enabled: true,
        },
      ],
    });
    expect(parseAntigravityAccounts(accountsJson, 'antigravity-gemini-4-neon')).toEqual({
      refreshToken: 'rt-gemini',
      projectId: 'p-managed',
    });
    expect(parseAntigravityAccounts(accountsJson, 'antigravity-claude-opus-5-5')).toEqual({
      refreshToken: 'rt-claude',
      projectId: 'p-claude',
    });
    expect(
      parseAntigravityAccounts(
        JSON.stringify({ accounts: [{ refreshToken: 'rt-off', enabled: false }] }),
      ),
    ).toBeUndefined();
    expect(parseAntigravityAccounts('bad')).toBeUndefined();

    expect(parseAntigravityRefreshParts('rt|proj|managed')).toEqual({
      refreshToken: 'rt',
      projectId: 'managed',
    });
    expect(parseAntigravityRefreshParts('rt|proj')).toEqual({
      refreshToken: 'rt',
      projectId: 'proj',
    });

    expect(parseLoadCodeAssistProject({ cloudaicompanionProject: 'proj-a' })).toBe('proj-a');
    expect(parseLoadCodeAssistProject({ cloudaicompanionProject: { id: 'proj-b' } })).toBe(
      'proj-b',
    );
    expect(parseLoadCodeAssistProject({})).toBeUndefined();

    const loadCalls: string[] = [];
    expect(
      await fetchAntigravityProjectId('tok', async (url) => {
        loadCalls.push(url);
        return new Response(JSON.stringify({ cloudaicompanionProject: 'proj-c' }));
      }),
    ).toBe('proj-c');
    expect(loadCalls).toEqual([ANTIGRAVITY_LOAD_CODE_ASSIST_URL]);

    const oauthCalls: Array<{ url: string; body: string }> = [];
    const refreshed = await refreshGoogleAccessToken(
      'rt-1',
      { clientId: 'cid', clientSecret: 'csec' },
      async (url, init) => {
        oauthCalls.push({ url, body: init?.body as string });
        return new Response(JSON.stringify({ access_token: 'at-1', expires_in: 3600 }));
      },
    );
    expect(refreshed.accessToken).toBe('at-1');
    expect(refreshed.expiresAt).toBeGreaterThan(Date.now());
    expect(oauthCalls[0]?.url).toBe(GOOGLE_OAUTH_TOKEN_URL);
    expect(oauthCalls[0]?.body).toContain('refresh_token=rt-1');
  });
});
