import { afterEach, describe, expect, test } from 'bun:test';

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
    antigravityFallback?: (modelID: string) => Promise<Quota>;
    cached?: Record<string, unknown>;
    spend?: () => Promise<number | undefined>;
  } = {},
) {
  const [model, setModel] = createStore({ current: options.model && { ...options.model } });
  const calls: string[] = [];
  const inputs: Array<{ providerID: string; modelID?: string }> = [];
  const listeners: Record<string, Array<() => void>> = {};
  let render: (() => JSX.Element) | undefined;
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
        quota: async (input: { providerID: string; modelID?: string }) => {
          calls.push(input.providerID);
          inputs.push(input);
          return (options.quota ?? (async () => ({ status: 'unsupported' }) as Quota))();
        },
      }),
    },
    ui: {
      model: { current: () => model.current },
      slot: (input: { append: string; render: () => JSX.Element }) => {
        expect(input.append).toBe('sidebar.content');
        render = input.render;
        return () => void (unregistered += 1);
      },
    },
  };

  const cleanup = registerQuotaSidebar(
    context as never,
    () => ({ name: 'go', color: '#ff8800' }),
    options.spend ?? (async () => undefined),
    options.antigravityFallback ??
      (async () => ({ status: 'unsupported', hint: 'Antigravity OAuth' })),
  );
  cleanups.push(cleanup);

  return {
    calls,
    inputs,
    cleanup,
    unregistered: () => unregistered,
    listeners: (type: string) => listeners[type]?.length ?? 0,
    select: (next: Model) => setModel('current', next),
    mount: async () => {
      const setup = await testRender(() => render!(), { width: 50, height: 8 });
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
    expect(frame).toEqual(['▼ Profile: go', 'Model Provider: none', 'no model selected']);
    expect(host.calls).toEqual([]);
  });

  test('shows the meters and the next reset of the selected provider', async () => {
    const resetsAt = Date.now() + 2 * 3_600_000 + 30_000;
    const host = makeHost({
      model: ANTHROPIC,
      quota: async () => ({
        status: 'ok',
        meters: [
          { label: '5h', percent: 20, resetsAt },
          { label: '7d', percent: 85 },
        ],
      }),
    });
    const { frame } = await frameOf(host);
    expect(frame[0]).toBe('▼ Profile: go');
    expect(frame[1]).toBe('Model Provider: Anthropic');
    expect(frame[2]).toBe('● 5h 20% · 7d 85%');
    expect(frame[3]).toMatch(/^resets in 2h/);
    expect(host.calls).toEqual(['anthropic']);
  });

  test('an unknown provider shows its ID', async () => {
    const host = makeHost({ model: { providerID: 'custom', modelID: 'x' } });
    const { frame } = await frameOf(host);
    expect(frame[1]).toBe('Model Provider: custom');
  });

  test('colors the leading dot after the most constrained meter', async () => {
    const color = async (percents: number[]) => {
      const host = makeHost({
        model: ANTHROPIC,
        quota: async () => ({
          status: 'ok',
          meters: percents.map((percent, index) => ({ label: `m${index}`, percent })),
        }),
      });
      const { setup } = await frameOf(host);
      const dot = setup
        .captureSpans()
        .lines.flatMap((line) => line.spans)
        .find((span) => span.text.startsWith('●'));
      return dot?.fg.toInts().slice(0, 3);
    };
    expect(await color([10, 20])).toEqual([0, 255, 0]);
    expect(await color([10, 80])).toEqual([255, 255, 0]);
    expect(await color([80, 100])).toEqual([255, 0, 0]);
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
      '● req 2%',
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
    expect(lines(setup.captureCharFrame())[1]).toBe('Model Provider: openai');
    expect(host.calls).toEqual(['anthropic', 'openai']);
  });

  test('clicking the header hides the provider line', async () => {
    const host = makeHost({ model: ANTHROPIC });
    const { setup } = await frameOf(host);
    await setup.mockMouse.click(2, 0);
    await setup.renderOnce();
    expect(lines(setup.captureCharFrame())).toEqual(['▶ Profile: go', 'n/a']);
  });
});

describe('quota sidebar cache', () => {
  const ok: Quota = { status: 'ok', meters: [{ label: '7d', percent: 5 }] };

  test('a reload keeps fresh answers and retries failed ones', async () => {
    const fresh = makeHost({
      model: ANTHROPIC,
      cached: { anthropic: { quota: ok, fetchedAt: Date.now() } },
    });
    expect((await frameOf(fresh)).frame[2]).toBe('● 7d 5%');
    expect(fresh.calls).toEqual([]);

    const failed = makeHost({
      model: ANTHROPIC,
      cached: { anthropic: { quota: { status: 'error', message: 'x' }, fetchedAt: Date.now() } },
      quota: async () => ok,
    });
    expect((await frameOf(failed)).frame[2]).toBe('● 7d 5%');
    expect(failed.calls).toEqual(['anthropic']);
  });

  test('a stale answer is fetched again', async () => {
    const host = makeHost({
      model: ANTHROPIC,
      cached: { anthropic: { quota: ok, fetchedAt: Date.now() - 60_000 } },
      quota: async () => ({ status: 'ok', meters: [{ label: '7d', percent: 9 }] }),
    });
    expect((await frameOf(host)).frame[2]).toBe('● 7d 9%');
    expect(host.calls).toEqual(['anthropic']);
  });

  const ANTIGRAVITY_GEMINI: Quota = {
    status: 'ok',
    meters: [
      { label: '5h', percent: 10 },
      { label: '7d', percent: 20 },
    ],
  };

  const ANTIGRAVITY_3P: Quota = {
    status: 'ok',
    meters: [
      { label: '5h', percent: 30 },
      { label: '7d', percent: 40 },
    ],
  };

  test('an Antigravity model sends its ID and shows 5h and 7d for its pool', async () => {
    const host = makeHost({
      model: { providerID: 'google', modelID: 'antigravity-gemini-4-neon' },
      quota: async () => ANTIGRAVITY_GEMINI,
    });
    const { frame } = await frameOf(host);
    expect(frame[1]).toBe('Model Provider: Google');
    expect(frame[2]).toBe('● 5h 10% · 7d 20%');
    expect(host.inputs).toEqual([{ providerID: 'google', modelID: 'antigravity-gemini-4-neon' }]);
  });

  test('Antigravity models share a cache entry per pool, apart from native Google', async () => {
    const native: Quota = { status: 'unsupported', hint: 'API key' };
    const host = makeHost({
      model: { providerID: 'google', modelID: 'antigravity-gemini-4-neon' },
      quota: async () => {
        const modelID = host.inputs.at(-1)?.modelID;
        if (!modelID) {
          return native;
        }
        return modelID.includes('claude') ? ANTIGRAVITY_3P : ANTIGRAVITY_GEMINI;
      },
    });
    const { setup } = await frameOf(host);

    // Another Gemini Antigravity model reuses the Gemini pool cache entry.
    host.select({ providerID: 'google', modelID: 'antigravity-gemini-4-hydrogen' });
    await flush();
    await setup.renderOnce();
    expect(lines(setup.captureCharFrame())[2]).toBe('● 5h 10% · 7d 20%');
    expect(host.inputs).toHaveLength(1);

    // Switching to Claude uses the 3p pool entry.
    host.select({ providerID: 'google', modelID: 'antigravity-claude-opus-5-5' });
    await flush();
    await setup.renderOnce();
    expect(lines(setup.captureCharFrame())[2]).toBe('● 5h 30% · 7d 40%');
    expect(host.inputs).toHaveLength(2);

    host.select({ providerID: 'google', modelID: 'gemini-2.5-pro' });
    await flush();
    await setup.renderOnce();
    expect(lines(setup.captureCharFrame())[2]).toBe('API key');
    expect(host.inputs).toEqual([
      { providerID: 'google', modelID: 'antigravity-gemini-4-neon' },
      { providerID: 'google', modelID: 'antigravity-claude-opus-5-5' },
      { providerID: 'google' },
    ]);
  });

  test('falls back to the TUI pool reader when the server returns unsupported for Antigravity', async () => {
    const fallbackCalls: string[] = [];
    const host = makeHost({
      model: { providerID: 'google', modelID: 'antigravity-gemini-4-neon' },
      quota: async () => ({ status: 'unsupported' }),
      antigravityFallback: async (modelID) => {
        fallbackCalls.push(modelID);
        return ANTIGRAVITY_GEMINI;
      },
    });
    const { frame } = await frameOf(host);
    expect(frame[2]).toBe('● 5h 10% · 7d 20%');
    expect(fallbackCalls).toEqual(['antigravity-gemini-4-neon']);
  });

  test('cleanup unregisters the slot and the idle listener', () => {
    const host = makeHost();
    expect(host.listeners('session.idle')).toBe(1);
    host.cleanup();
    expect(host.listeners('session.idle')).toBe(0);
    expect(host.unregistered()).toBe(1);
  });
});
