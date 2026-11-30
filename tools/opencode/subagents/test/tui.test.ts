import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';

import type { JSX } from 'solid-js';

import indexPlugin from '../index.js';

// OpenTUI's Bun plugin compiles the plugin's JSX with Solid's reactive transform and swaps Solid's server
// build for the client one, as the host does. It only applies to modules loaded after it, so
// everything that touches Solid is imported dynamically.
const { ensureSolidTransformPlugin } = await import('@opentui/solid/bun-plugin');
ensureSolidTransformPlugin();
const { testRender } = await import('@opentui/solid');
const { PluginContextProvider } = await import('@opencode/plugin/tui');
const { createComponent } = await import('solid-js');
const { createStore, produce } = await import('solid-js/store');
const { default: plugin } = await import('../src/tui.js');

interface Session {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
  outcome?: 'succeeded' | 'failed' | 'interrupted';
  model?: { providerID: string; id: string; variant?: string };
  location: { directory: string };
  time: { created: number; updated: number; busy?: number; idle?: number };
}

const tokens = (input: number) => ({
  input,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
});

function makeHost(
  sessions: Session[],
  options: { running?: string[]; messages?: Record<string, unknown[]> } = {},
) {
  const byID = new Map(sessions.map((s) => [s.id, s]));
  const calls = {
    sync: [] as Array<[string, unknown]>,
    messageSync: [] as string[],
    modelSync: [] as string[],
    navigate: [] as unknown[],
    unregistered: 0,
  };
  let render: ((props: { sessionID: string }) => JSX.Element) | undefined;
  let slot: string | undefined;
  const root = (id: string): string => {
    const parent = byID.get(id)?.parentID;
    return parent && byID.has(parent) ? root(parent) : id;
  };

  const context = {
    theme: {
      text: {
        base: '#ffffff',
        muted: '#888888',
        faint: '#444444',
        feedback: {
          warning: { base: '#ffff00' },
          success: { base: '#00ff00' },
          error: { base: '#ff0000' },
        },
      },
    },
    storage: {
      store: <T extends object>(_key: string, input: { initial: T }) => {
        const [state, setState] = createStore(input.initial);
        return [state, (update: (draft: T) => void) => setState(produce(update))] as const;
      },
    },
    ui: {
      slot: (input: { append: string; render: (props: { sessionID: string }) => JSX.Element }) => {
        slot = input.append;
        render = input.render;
        return () => void (calls.unregistered += 1);
      },
      router: { navigate: (route: unknown) => void calls.navigate.push(route) },
    },
    data: {
      session: {
        root,
        get: (id: string) => byID.get(id),
        family: (id: string) => sessions.filter((s) => root(s.id) === id).map((s) => s.id),
        status: (id: string) => (options.running?.includes(id) ? 'running' : 'idle'),
        sync: async (id: string, input?: unknown) => void calls.sync.push([id, input]),
        message: {
          sync: async (id: string) => void calls.messageSync.push(id),
          list: (id: string) => options.messages?.[id] ?? [],
        },
      },
      location: {
        model: {
          sync: async ({ directory }: { directory: string }) =>
            void calls.modelSync.push(directory),
          list: () => [
            {
              providerID: 'anthropic',
              id: 'haiku',
              modelID: 'claude-haiku-5-5',
              name: 'Claude Haiku 5.5',
            },
          ],
        },
      },
    },
  };

  const cleanup = plugin.setup!(context as never) as () => void;

  return {
    calls,
    cleanup,
    slot: () => slot,
    mount: async (sessionID: string, width = 60) => {
      const setup = await testRender(
        () =>
          createComponent(PluginContextProvider, {
            value: context as never,
            get children() {
              return render!({ sessionID });
            },
          }),
        { width, height: 16 },
      );
      mounted.push(setup);
      // The lanes size themselves after the first layout pass.
      await setup.renderOnce();
      await setup.flush();
      await setup.renderOnce();
      return setup;
    },
  };
}

const mounted: Array<{ renderer: { destroy(): void } }> = [];
afterEach(() => {
  for (const setup of mounted.splice(0)) {
    setup.renderer.destroy();
  }
  setSystemTime();
});

const lines = (frame: string) => frame.split('\n').map((line) => line.trimEnd());

const ROOT: Session = {
  id: 'root',
  location: { directory: '/repo' },
  time: { created: 0, updated: 0 },
};

describe('server entry', () => {
  test('is a no-op plugin', () => {
    expect(indexPlugin.id).toBe('dotfiles.subagents');
    expect(indexPlugin.setup()).toBeUndefined();
  });
});

describe('subagents sidebar', () => {
  test('registers in the sidebar and returns its unregister', () => {
    const host = makeHost([ROOT]);
    expect(host.slot()).toBe('sidebar.content');
    host.cleanup();
    expect(host.calls.unregistered).toBe(1);
  });

  test('an empty session shows zero counts and a placeholder', async () => {
    const host = makeHost([ROOT]);
    const setup = await host.mount('root');
    expect(lines(setup.captureCharFrame()).slice(0, 3)).toEqual([
      '▼ Subagents',
      '● 0 run · ✓ 0 done · ✕ 0 errors',
      'no subagents yet',
    ]);
    // The real root loads its children.
    expect(host.calls.sync).toEqual([['root', { children: true }]]);
  });

  test('draws one lane per subagent, nested ones indented under their parent', async () => {
    const host = makeHost(
      [
        ROOT,
        {
          id: 'a',
          parentID: 'root',
          title: 'Explore',
          agent: 'explore',
          outcome: 'succeeded',
          model: { providerID: 'anthropic', id: 'haiku', variant: 'high' },
          location: { directory: '/repo' },
          time: { created: 0, updated: 30_000, idle: 30_000 },
        },
        {
          id: 'b',
          parentID: 'a',
          agent: 'general',
          outcome: 'failed',
          location: { directory: '/other' },
          time: { created: 10_000, updated: 20_000 },
        },
        {
          id: 'c',
          parentID: 'root',
          outcome: 'interrupted',
          location: { directory: '/repo' },
          time: { created: 20_000, updated: 25_000 },
        },
      ],
      { messages: { a: [{ type: 'assistant', tokens: tokens(46_200) }] } },
    );
    const setup = await host.mount('root');
    const frame = lines(setup.captureCharFrame());

    expect(frame[1]).toBe('● 0 run · ✓ 1 done · ✕ 1 errors · ■ 1');
    expect(frame[2]).toMatch(/^✓ 1: Explore +0:30$/);
    expect(frame[3]).toMatch(/^  ━+$/);
    expect(frame[4]).toMatch(/^  explore · Haiku 5\.5 · high +46K$/);
    expect(frame[5]).toMatch(/^✕ ↳ general +0:10$/);
    expect(frame[6]).toMatch(/^  ·+━+·+$/);
    expect(frame[7]).toBe('  general');
    expect(frame[8]).toMatch(/^■ 2: subagent +0:05$/);
    expect(frame[9]).toMatch(/^  ·+━+·+$/);
    expect(frame[10]).toBe('');

    expect(host.calls.messageSync).toEqual(['a', 'b', 'c']);
    expect(host.calls.modelSync).toEqual(['/repo', '/other']);
  });

  test('a running subagent counts as running and its clock runs to now', async () => {
    const start = 1_800_000_000_000;
    setSystemTime(start + 65_000);
    const host = makeHost(
      [
        ROOT,
        {
          id: 'a',
          parentID: 'root',
          title: 'Work',
          location: ROOT.location,
          time: { created: start, updated: start },
        },
      ],
      { running: ['a'] },
    );
    const setup = await host.mount('root');
    const frame = lines(setup.captureCharFrame());
    expect(frame[1]).toBe('● 1 run · ✓ 0 done · ✕ 0 errors');
    expect(frame[2]).toMatch(/^◐ 1: Work +1:05$/);
    expect(frame[3]).toMatch(/^  ━+$/);
  });

  test('opened on a subagent, loads its parent instead of its children', async () => {
    const host = makeHost([
      { id: 'child', parentID: 'root', location: ROOT.location, time: { created: 0, updated: 0 } },
    ]);
    await host.mount('child');
    expect(host.calls.sync).toEqual([['root', undefined]]);
  });

  test('clicking the header collapses the list; clicking a lane opens its session', async () => {
    const host = makeHost([
      ROOT,
      {
        id: 'a',
        parentID: 'root',
        title: 'Explore',
        outcome: 'succeeded',
        location: ROOT.location,
        time: { created: 0, updated: 1_000, idle: 1_000 },
      },
    ]);
    const setup = await host.mount('root');

    await setup.mockMouse.click(4, 2);
    expect(host.calls.navigate).toEqual([{ type: 'session', sessionID: 'a' }]);

    await setup.mockMouse.click(2, 0);
    await setup.renderOnce();
    const frame = lines(setup.captureCharFrame());
    expect(frame[0]).toBe('▶ Subagents');
    expect(frame[1]).toBe('● 0 run · ✓ 1 done · ✕ 0 errors');
    expect(frame[2]).toBe('');
  });
});
