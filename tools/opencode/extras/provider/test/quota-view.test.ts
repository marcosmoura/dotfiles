import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';

import type { JSX } from 'solid-js';

import type { Quota } from '../src/quota.js';

// OpenTUI's Bun plugin compiles the sidebar's JSX with Solid's reactive transform and swaps Solid's
// server build for the client one, as the host does. It only applies to modules loaded after it,
// so everything that touches Solid is imported dynamically.
const { ensureSolidTransformPlugin } = await import('@opentui/solid/bun-plugin');
ensureSolidTransformPlugin();
const { testRender } = await import('@opentui/solid');
const { createStore, produce } = await import('solid-js/store');
const { registerQuotaSidebar } = await import('../src/quota-view.js');

type Model = { providerID: string; modelID: string } | undefined;

function makeHost(
  options: {
    model?: Model;
    quota?: () => Promise<Quota>;
    cached?: Record<string, unknown>;
    spend?: () => Promise<number | undefined>;
    messages?: unknown[];
  } = {},
) {
  const [model, setModel] = createStore({ current: options.model && { ...options.model } });
  const calls: string[] = [];
  const inputs: Array<{ providerID: string }> = [];
  const listeners: Record<string, Array<() => void>> = {};
  let render: ((props: { sessionID: string }) => JSX.Element) | undefined;
  let unregistered = 0;

  const store = <T extends object>(initial: T) => {
    const [state, setState] = createStore(initial);
    return [state, (update: (draft: T) => void) => setState(produce(update))] as const;
  };

  const context = {
    location: { directory: '/repo' },
    theme: {
      text: {
        base: '#ffffff',
        muted: '#888888',
        faint: '#444444',
        feedback: {
          success: { base: '#00ff00' },
          warning: { base: '#ffff00' },
          error: { base: '#ff0000' },
        },
      },
    },
    storage: {
      memory: <T extends object>(_key: string, input: { initial: T }) =>
        store(options.cached ? ({ entries: options.cached } as T) : input.initial),
      store: <T extends object>(_key: string, input: { initial: T }) => store(input.initial),
    },
    data: {
      on: (type: string, handler: () => void) => {
        (listeners[type] ??= []).push(handler);
        return () => {
          listeners[type] = listeners[type]!.filter((item) => item !== handler);
        };
      },
      session: { message: { list: () => options.messages ?? [] } },
      location: {
        default: () => ({ directory: '/repo' }),
        provider: {
          list: () => [
            { id: 'anthropic', name: 'Anthropic' },
            { id: 'google', name: 'Google' },
          ],
        },
      },
    },
    client: {
      rpc: () => ({
        quota: async (input: { providerID: string }) => {
          calls.push(input.providerID);
          inputs.push(input);
          return (options.quota ?? (async () => ({ status: 'unsupported' }) as Quota))();
        },
      }),
    },
    ui: {
      model: { current: () => model.current },
      slot: (input: { append: string; render: (props: { sessionID: string }) => JSX.Element }) => {
        expect(input.append).toBe('sidebar.content');
        render = input.render;
        return () => void (unregistered += 1);
      },
    },
  };

  const cleanup = registerQuotaSidebar(context as never, options.spend ?? (async () => undefined));
  cleanups.push(cleanup);

  return {
    calls,
    inputs,
    cleanup,
    unregistered: () => unregistered,
    listeners: (type: string) => listeners[type]?.length ?? 0,
    select: (next: Model) => setModel('current', next),
    mount: async () => {
      const setup = await testRender(() => render!({ sessionID: 's1' }), { width: 50, height: 8 });
      mounted.push(setup);
      await setup.renderOnce();
      return setup;
    },
  };
}

const mounted: Array<{ renderer: { destroy(): void } }> = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const setup of mounted.splice(0)) {
    setup.renderer.destroy();
  }
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  setSystemTime();
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const lines = (frame: string) =>
  frame
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean);

async function frameOf(host: ReturnType<typeof makeHost>) {
  const setup = await host.mount();
  await flush();
  await setup.renderOnce();
  return { setup, frame: lines(setup.captureCharFrame()) };
}

const ANTHROPIC = { providerID: 'anthropic', modelID: 'claude-opus-5-5' };

describe('quota sidebar rendering', () => {
  test('without a selected model, says so', async () => {
    const host = makeHost();
    const { frame } = await frameOf(host);
    expect(frame).toEqual(['▼ Provider', 'none', 'no model selected']);
    expect(host.calls).toEqual([]);
  });

  test('shows the provider, the meters and when the next reset is', async () => {
    const resetsAt = new Date(2026, 11, 12, 10, 0).getTime();
    setSystemTime(new Date(2026, 11, 12, 8, 0));
    const host = makeHost({
      model: ANTHROPIC,
      quota: async () => ({
        status: 'ok',
        meters: [
          { label: '5h', percent: 20, resetsAt },
          { label: '7d', percent: 85 },
          { label: 'Fable', percent: 30 },
        ],
      }),
    });
    const { frame } = await frameOf(host);
    expect(frame).toEqual([
      '▼ Provider',
      'Anthropic',
      '5h 20% · 7d 85% · Fable 30%',
      'resets Dec 12 at 10am',
    ]);
    expect(host.calls).toEqual(['anthropic']);
  });

  test('an unknown provider shows its ID', async () => {
    const host = makeHost({ model: { providerID: 'custom', modelID: 'x' } });
    const { frame } = await frameOf(host);
    expect(frame.slice(0, 2)).toEqual(['▼ Provider', 'custom']);
  });

  test('colors each meter by how much of it is used', async () => {
    const host = makeHost({
      model: ANTHROPIC,
      quota: async () => ({
        status: 'ok',
        meters: [
          { label: 'a', percent: 10 },
          { label: 'b', percent: 80 },
          { label: 'c', percent: 100 },
        ],
      }),
    });
    const { setup } = await frameOf(host);
    const spans = setup.captureSpans().lines.flatMap((line) => line.spans);
    const color = (text: string) =>
      spans
        .find((span) => span.text.trim() === text)
        ?.fg.toInts()
        .slice(0, 3);
    expect(color('a 10%')).toEqual([0, 255, 0]);
    expect(color('b 80%')).toEqual([255, 255, 0]);
    expect(color('c 100%')).toEqual([255, 0, 0]);
  });

  test('states the reason when there are no meters', async () => {
    const statusOf = async (quota: () => Promise<Quota>) => {
      const host = makeHost({ model: ANTHROPIC, quota });
      const { frame } = await frameOf(host);
      return frame[2];
    };
    expect(await statusOf(async () => ({ status: 'error', message: 'boom' }))).toBe('unavailable');
    expect(await statusOf(async () => ({ status: 'unsupported', hint: 'API key' }))).toBe(
      'API key',
    );
    expect(await statusOf(async () => ({ status: 'unsupported' }))).toBe('n/a');
    expect(await statusOf(async () => ({ status: 'ok', meters: [] }))).toBe('n/a');
    expect(
      await statusOf(async () => {
        throw new Error('down');
      }),
    ).toBe('unavailable');
  });

  test("adds this month's spend for Anthropic when an Admin key reports it", async () => {
    const withMeters = makeHost({
      model: ANTHROPIC,
      quota: async () => ({ status: 'ok', meters: [{ label: 'req', percent: 2 }] }),
      spend: async () => 12.345,
    });
    expect((await frameOf(withMeters)).frame.slice(2)).toEqual([
      'req 2%',
      '$12.35 spent this month',
    ]);

    const noRequests = makeHost({
      model: ANTHROPIC,
      quota: async () => ({ status: 'unsupported', hint: 'no requests yet' }),
      spend: async () => 0,
    });
    expect((await frameOf(noRequests)).frame.slice(2)).toEqual(['$0.00 spent this month']);

    const failing = makeHost({
      model: ANTHROPIC,
      quota: async () => ({ status: 'unsupported', hint: 'no requests yet' }),
      spend: async () => {
        throw new Error('HTTP 401');
      },
    });
    expect((await frameOf(failing)).frame.slice(2)).toEqual(['unavailable']);

    let asked = false;
    const other = makeHost({
      model: { providerID: 'openai', modelID: 'gpt' },
      spend: async () => ((asked = true), 1),
    });
    expect((await frameOf(other)).frame.slice(2)).toEqual(['n/a']);
    expect(asked).toBe(false);
  });

  test('shows a placeholder while loading', async () => {
    const host = makeHost({ model: ANTHROPIC, quota: () => new Promise(() => {}) });
    const { frame } = await frameOf(host);
    expect(frame[2]).toBe('…');
  });

  test('asks to restart the service when its server half is not loaded', async () => {
    const host = makeHost({
      model: ANTHROPIC,
      quota: async () => {
        throw { type: 'rpc.unavailable' };
      },
    });
    const { frame } = await frameOf(host);
    expect(frame[2]).toBe('restart service');
  });

  test('follows the selected model to another provider', async () => {
    const host = makeHost({ model: ANTHROPIC });
    const { setup } = await frameOf(host);
    host.select({ providerID: 'openai', modelID: 'gpt' });
    await flush();
    await setup.renderOnce();
    expect(lines(setup.captureCharFrame()).slice(0, 2)).toEqual(['▼ Provider', 'openai']);
    expect(host.calls).toEqual(['anthropic', 'openai']);
  });

  test('clicking the header collapses the section to its header', async () => {
    const host = makeHost({ model: ANTHROPIC });
    const { setup } = await frameOf(host);
    await setup.mockMouse.click(2, 0);
    await setup.renderOnce();
    // As MCP's header shows its count: the provider, muted.
    expect(lines(setup.captureCharFrame())).toEqual(['▶ Provider (Anthropic)']);
    expect(setup.captureSpans().lines[0]!.spans.map((span) => span.text)).toContain(' (Anthropic)');
  });

  test("the session's latest answer speed follows the provider, as its footer measures it", async () => {
    const host = makeHost({
      model: ANTHROPIC,
      messages: [
        { id: 'm1', type: 'user', time: { created: 0 } },
        // 100 tokens over the 0.5s each of two steps streamed, after their first tokens.
        {
          id: 'm2',
          type: 'assistant',
          time: { created: 0, firstToken: 1000, streamed: 1500 },
          tokens: { output: 40, reasoning: 10 },
        },
        {
          id: 'm3',
          type: 'assistant',
          time: { created: 2000, firstToken: 2500, streamed: 3000 },
          tokens: { output: 50, reasoning: 0 },
        },
      ],
    });
    const { frame } = await frameOf(host);
    expect(frame[1]).toBe('Anthropic - 100.0 tok/s');
  });
});

describe('quota sidebar cache', () => {
  const ok: Quota = { status: 'ok', meters: [{ label: '7d', percent: 5 }] };

  test('a reload keeps fresh answers and retries failed ones', async () => {
    const fresh = makeHost({
      model: ANTHROPIC,
      cached: { anthropic: { quota: ok, fetchedAt: Date.now() } },
    });
    expect((await frameOf(fresh)).frame[2]).toBe('7d 5%');
    expect(fresh.calls).toEqual([]);

    const failed = makeHost({
      model: ANTHROPIC,
      cached: { anthropic: { quota: { status: 'error', message: 'x' }, fetchedAt: Date.now() } },
      quota: async () => ok,
    });
    expect((await frameOf(failed)).frame[2]).toBe('7d 5%');
    expect(failed.calls).toEqual(['anthropic']);
  });

  test('a stale answer is fetched again', async () => {
    const host = makeHost({
      model: ANTHROPIC,
      cached: { anthropic: { quota: ok, fetchedAt: Date.now() - 60_000 } },
      quota: async () => ({ status: 'ok', meters: [{ label: '7d', percent: 9 }] }),
    });
    expect((await frameOf(host)).frame[2]).toBe('7d 9%');
    expect(host.calls).toEqual(['anthropic']);
  });

  test('cleanup unregisters the slot and the idle listener', () => {
    const host = makeHost();
    expect(host.listeners('session.idle')).toBe(1);
    host.cleanup();
    expect(host.listeners('session.idle')).toBe(0);
    expect(host.unregistered()).toBe(1);
  });
});
