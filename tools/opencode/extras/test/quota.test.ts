import { describe, expect, test } from 'bun:test';

import {
  claudeCodeLogin,
  ANTHROPIC_COST_URL,
  expireMeters,
  fetchAnthropicMonthSpend,
  fetchAnthropicUsage,
  formatResetAt,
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
  test('reads the windows the account has from its limits list', () => {
    // The shape Anthropic answered with on 2026-12-12, cut to what is read.
    const meters = parseAnthropicUsage({
      five_hour: { utilization: 24, resets_at: '2026-12-12T06:20:00.408159+00:00' },
      seven_day: { utilization: 71, resets_at: '2026-12-12T09:00:00.408176+00:00' },
      seven_day_opus: null,
      limits: [
        {
          kind: 'session',
          percent: 24,
          resets_at: '2026-12-12T06:20:00.408159+00:00',
          scope: null,
        },
        {
          kind: 'weekly_all',
          percent: 71,
          resets_at: '2026-12-12T09:00:00.408176+00:00',
          scope: null,
        },
        {
          kind: 'weekly_scoped',
          percent: 30,
          resets_at: '2026-12-12T09:00:00.408317+00:00',
          scope: { model: { id: null, display_name: 'Fable' }, surface: null },
        },
        {
          kind: 'weekly_scoped',
          percent: 100,
          scope: { model: { display_name: 'Claude Sonnet' } },
        },
        { kind: 'something_new', percent: 5 },
      ],
    });
    expect(meters).toEqual([
      { label: '5h', percent: 24, resetsAt: Date.parse('2026-12-12T06:20:00.408159+00:00') },
      { label: '7d', percent: 71, resetsAt: Date.parse('2026-12-12T09:00:00.408176+00:00') },
      { label: 'Fable', percent: 30, resetsAt: Date.parse('2026-12-12T09:00:00.408317+00:00') },
      { label: 'Sonnet', percent: 100, limited: true },
    ]);
  });

  test('the limits list wins over the Ultra flag', () => {
    expect(
      parseAnthropicUsage({ limits: [{ kind: 'session', percent: 3 }] }, { fiveHour: false }),
    ).toEqual([{ label: '5h', percent: 3 }]);
  });

  test('without a usable limits list, reads the five-hour and seven-day windows', () => {
    const meters = parseAnthropicUsage({
      five_hour: { utilization: 23.4, resets_at: '2026-11-28T15:00:00Z' },
      seven_day: { utilization: 100, resets_at: '2026-12-01T00:00:00Z' },
      seven_day_opus: null,
      limits: [null, 3, { kind: 'weekly_scoped', percent: 4 }, { kind: 'session', percent: '12' }],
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
    expect(parseAnthropicUsage({ limits: 'none' })).toEqual([]);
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
    // Max 20x is still Max.
    expect(login({ subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' })).toEqual({
      token: 'a',
      ultra: false,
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
  test('reset times, in local time', () => {
    expect(formatResetAt(new Date(2026, 11, 12, 10, 0).getTime())).toBe('Dec 12 at 10am');
    expect(formatResetAt(new Date(2026, 0, 3, 15, 5).getTime())).toBe('Jan 3 at 3:05pm');
    expect(formatResetAt(new Date(2026, 5, 1, 0, 30).getTime())).toBe('Jun 1 at 12:30am');
    expect(formatResetAt(new Date(2026, 5, 1, 12, 0).getTime())).toBe('Jun 1 at 12pm');
    // 9:59:59.6 is 10am.
    expect(formatResetAt(new Date(2026, 11, 12, 9, 59, 59, 600).getTime())).toBe('Dec 12 at 10am');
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
    ).toBe(3_600_000);
    expect(
      nextReset(
        [
          { label: '5h', percent: 90, resetsAt: 3_600_000 },
          { label: 'wk', percent: 100, resetsAt: 90 * 60_000, limited: true },
        ],
        0,
      ),
    ).toBe(90 * 60_000);
    expect(nextReset([{ label: '5h', percent: 0 }], 0)).toBeUndefined();
    expect(nextReset([{ label: '5h', percent: 10, resetsAt: 5 }], 10)).toBeUndefined();
  });

  test('severity thresholds', () => {
    expect(severity({ label: '', percent: 69 })).toBe('normal');
    expect(severity({ label: '', percent: 70 })).toBe('warning');
    expect(severity({ label: '', percent: 50, limited: true })).toBe('error');
  });
});
