import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';

import { RGBA } from '@opentui/core';
import type { JSX } from 'solid-js';

// OpenTUI's Bun plugin compiles the plugin's JSX with Solid's reactive transform and swaps Solid's server
// build for the client one, as the host does. It only applies to modules loaded after it, so
// everything that touches Solid is imported dynamically.
const { ensureSolidTransformPlugin } = await import('@opentui/solid/bun-plugin');
ensureSolidTransformPlugin();
const { testRender } = await import('@opentui/solid');
const { PluginContextProvider } = await import('@opencode/plugin/tui');
const { createComponent } = await import('solid-js');
const { createStore, produce } = await import('solid-js/store');
const { registerSubagentsSidebar } = await import('../src/subagents.js');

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
          info: { base: '#0000ff' },
          success: { base: '#00ff00' },
          error: { base: '#ff0000' },
        },
      },
      // As catppuccin's: the theme's own blue sits at 400, the other steps are greyed tints.
      hue: {
        interactive: {
          '200': RGBA.fromHex('#8a94a4'),
          '400': RGBA.fromHex('#0000ff'),
          '500': RGBA.fromHex('#657ea8'),
        },
      },
      background: { raised: { high: '#222222' } },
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

  const cleanup = registerSubagentsSidebar(context as never);

  return {
    calls,
    cleanup,
    slot: () => slot,
    mount: async (sessionID: string, width = 60, height = 16) => {
      const setup = await testRender(
        () =>
          createComponent(PluginContextProvider, {
            value: context as never,
            get children() {
              return render!({ sessionID });
            },
          }),
        { width, height },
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

describe('subagents sidebar', () => {
  test('registers in the sidebar and returns its unregister', () => {
    const host = makeHost([ROOT]);
    expect(host.slot()).toBe('sidebar.content');
    host.cleanup();
    expect(host.calls.unregistered).toBe(1);
  });

  test('an empty session shows a placeholder', async () => {
    const host = makeHost([ROOT]);
    const setup = await host.mount('root');
    expect(lines(setup.captureCharFrame()).slice(0, 3)).toEqual([
      '▼ Subagents',
      'no subagents yet',
      '',
    ]);
    // The real root loads its children.
    expect(host.calls.sync).toEqual([['root', { children: true }]]);
  });

  test('lists the newest subagent first, nested ones indented under their parent', async () => {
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

    expect(frame[1]).toMatch(/^■ 2: subagent +0:05$/);
    expect(frame[2]).toBe('');
    expect(frame[3]).toMatch(/^  ·+─+·+$/);
    expect(frame[4]).toMatch(/^✓ 1: Explore +0:30$/);
    expect(frame[5]).toMatch(/^  explore · Haiku 5\.5 · high +46K$/);
    expect(frame[6]).toMatch(/^  ─+$/);
    expect(frame[7]).toMatch(/^✕ ↳ general +0:10$/);
    expect(frame[8]).toBe('  general');
    expect(frame[9]).toMatch(/^  ·+─+·+$/);
    expect(frame[10]).toBe('');

    expect(host.calls.messageSync).toEqual(['a', 'b', 'c']);
    expect(host.calls.modelSync).toEqual(['/repo', '/other']);
  });

  test('a running subagent spins and its clock runs to now', async () => {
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
    expect(frame[1]).toMatch(/^⠋ 1: Work +1:05$/);
    expect(frame[2]).toBe('');
    expect(frame[3]).toMatch(/^  ─+$/);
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

    await setup.mockMouse.click(4, 1);
    expect(host.calls.navigate).toEqual([{ type: 'session', sessionID: 'a' }]);

    await setup.mockMouse.click(2, 0);
    await setup.renderOnce();
    const frame = lines(setup.captureCharFrame());
    expect(frame[0]).toBe('▶ Subagents');
    expect(frame[1]).toBe('');
  });

  const finished = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `s${i + 1}`,
      parentID: 'root',
      title: `task ${i + 1}`,
      outcome: 'succeeded' as const,
      location: ROOT.location,
      time: { created: i * 1_000, updated: i * 1_000 + 500, idle: i * 1_000 + 500 },
    }));
  const running = (n: number, from: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `r${i + 1}`,
      parentID: 'root',
      title: `run ${i + 1}`,
      location: ROOT.location,
      // Each went busy later than the one spawned before it, so start order is the reverse of spawn order.
      time: {
        created: from + i * 1_000,
        updated: from + (n - i) * 10_000,
        busy: from + (n - i) * 10_000,
      },
    }));

  test('lists the five newest until "N more…" is clicked; the link is blue and shaded under the pointer', async () => {
    const host = makeHost([ROOT, ...finished(9)]);
    const setup = await host.mount('root', 60, 40);
    let frame = lines(setup.captureCharFrame());
    expect(frame[1]).toMatch(/^✓ 9: task 9 /);
    expect(frame[13]).toMatch(/^✓ 5: task 5 /);
    expect(frame[16]).toMatch(/^ {20,}4 more…$/);
    const spans = () => setup.captureSpans().lines[16]!.spans;
    const link = spans().find((span) => span.text.trim() !== '');
    expect(link?.fg.toInts().slice(0, 3)).toEqual([0, 0, 255]);

    const before = spans()[0]!.bg.toInts().slice(0, 3);
    await setup.mockMouse.moveTo(30, 16);
    await setup.renderOnce();
    expect(spans()[0]!.bg.toInts().slice(0, 3)).toEqual([34, 34, 34]);
    await setup.mockMouse.moveTo(30, 30);
    await setup.renderOnce();
    expect(spans()[0]!.bg.toInts().slice(0, 3)).toEqual(before);

    await setup.mockMouse.click(30, 16);
    await setup.renderOnce();
    frame = lines(setup.captureCharFrame());
    expect(frame[25]).toMatch(/^✓ 1: task 1 /);
    expect(frame[28]).toMatch(/^ {20,}show less$/);
  });

  test('lists running subagents first by start time, then a blank line, then the newest finished', async () => {
    setSystemTime(200_000);
    const host = makeHost([ROOT, ...finished(9), ...running(2, 20_000)], {
      running: ['r1', 'r2'],
    });
    const setup = await host.mount('root', 60, 40);
    const frame = lines(setup.captureCharFrame());
    // r1 and r2 are the 10th and 11th spawned, but r2 started first.
    expect(frame[1]).toMatch(/^⠋ 11: run 2 /);
    expect(frame[4]).toMatch(/^⠋ 10: run 1 /);
    expect(frame[7]).toBe('');
    expect(frame[8]).toMatch(/^✓ 9: task 9 /);
    expect(frame[14]).toMatch(/^✓ 7: task 7 /);
    expect(frame[17]).toMatch(/^ {20,}6 more…$/);
  });

  test('lists every running subagent, even past five', async () => {
    setSystemTime(200_000);
    const host = makeHost([ROOT, ...finished(2), ...running(6, 10_000)], {
      running: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'],
    });
    const setup = await host.mount('root', 60, 40);
    const frame = lines(setup.captureCharFrame());
    expect(frame.filter((line) => line.startsWith('⠋'))).toHaveLength(6);
    expect(frame[19]).toMatch(/^ {20,}2 more…$/);
  });

  test('shades a subagent under the pointer', async () => {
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
    const bg = (row: number) => setup.captureSpans().lines[row]!.spans[0]!.bg.toInts().slice(0, 3);
    const before = bg(2);
    await setup.mockMouse.moveTo(10, 2);
    await setup.renderOnce();
    expect([1, 2, 3].map(bg)).toEqual([
      [34, 34, 34],
      [34, 34, 34],
      [34, 34, 34],
    ]);
    await setup.mockMouse.moveTo(10, 8);
    await setup.renderOnce();
    expect(bg(2)).toEqual(before);
  });
});
