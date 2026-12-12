import { afterEach, describe, expect, test } from 'bun:test';

import type { JSX } from 'solid-js';

// OpenTUI's Bun plugin compiles the plugin's JSX with Solid's reactive transform and swaps Solid's
// server build for the client one, as the host does. It only applies to modules loaded after it,
// so everything that touches Solid is imported dynamically.
const { ensureSolidTransformPlugin } = await import('@opentui/solid/bun-plugin');
ensureSolidTransformPlugin();
const { testRender } = await import('@opentui/solid');
const { PluginContextProvider } = await import('@opencode/plugin/tui');
const { createComponent, createSignal } = await import('solid-js');
const { createStore, produce } = await import('solid-js/store');
const { olderMessages, registerSkillsSidebar } = await import('../src/skills-view.js');

const call = (id: string, status = 'completed') => ({
  type: 'tool',
  name: 'skill',
  state: { status, input: { id }, content: [{ text: `<skill_content name="${id}">` }] },
});

const SKILLS = [
  { id: 'deck', name: 'deck', description: 'Drive deck' },
  { id: 'rex', name: 'rex', description: 'Drive rex' },
  { id: 'browser', name: 'Browser', description: 'Browse', autoinvoke: false },
  { id: 'apple', name: 'apple-design', description: 'Review designs' },
];

function makeHost(
  options: {
    skills?: unknown[];
    messages?: unknown[];
    /** Older pages, newest first, as the server hands them over. */
    pages?: unknown[][];
    agentRules?: unknown[];
    /** The location's skills are not read yet. */
    unread?: boolean;
    /** The session names no agent: it runs the default one, which the host lists first. */
    noAgent?: boolean;
    /** Sessions whose older pages never arrive. */
    pendingSessions?: string[];
  } = {},
) {
  const calls = { skillSync: 0, pages: [] as unknown[], unregistered: 0 };
  let render: ((props: { sessionID: string }) => JSX.Element) | undefined;
  const location = { directory: '/repo' };
  const context = {
    theme: {
      text: {
        base: '#ffffff',
        muted: '#888888',
        feedback: {
          success: { base: '#00ff00' },
          warning: { base: '#ffff00' },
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
        expect(input.append).toBe('sidebar.content');
        render = input.render;
        return () => void (calls.unregistered += 1);
      },
    },
    client: {
      message: {
        list: async (input: { sessionID: string; cursor?: string }) => {
          calls.pages.push(input);
          if (options.pendingSessions?.includes(input.sessionID)) {
            return new Promise(() => {});
          }
          const at = input.cursor ? Number(input.cursor) : 0;
          const pages = options.pages ?? [];
          return {
            data: pages[at] ?? [],
            cursor: { next: at + 1 < pages.length ? String(at + 1) : null },
          };
        },
      },
    },
    data: {
      session: {
        get: () => (options.noAgent ? { location } : { agent: 'build', location }),
        message: { list: () => options.messages ?? [] },
      },
      location: {
        skill: {
          list: () => (options.unread ? undefined : (options.skills ?? SKILLS)),
          sync: async () => void (calls.skillSync += 1),
        },
        agent: {
          list: () => [
            { id: options.noAgent ? 'default' : 'build', permissions: options.agentRules ?? [] },
            { id: 'other', permissions: [] },
          ],
          sync: async () => {},
        },
      },
    },
  };
  const cleanup = registerSkillsSidebar(context as never);

  return {
    calls,
    cleanup,
    mount: async (height = 12, sessionID: () => string = () => 's1') => {
      const setup = await testRender(
        () =>
          createComponent(PluginContextProvider, {
            value: context as never,
            get children() {
              return render!({
                get sessionID() {
                  return sessionID();
                },
              });
            },
          }),
        { width: 34, height },
      );
      mounted.push(setup);
      // The older pages are read after the first frame.
      await setup.renderOnce();
      await new Promise((resolve) => setTimeout(resolve, 0));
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
});

const lines = (frame: string) => frame.split('\n').map((line) => line.trimEnd());

describe('skills sidebar', () => {
  test('lists the skills, loaded first, with their state in the dot and the name', async () => {
    const host = makeHost({ messages: [{ id: 'm2', type: 'assistant', content: [call('rex')] }] });
    const setup = await host.mount();
    expect(lines(setup.captureCharFrame()).slice(0, 6)).toEqual([
      '▼ Skills',
      '• rex',
      '• apple-design',
      '• deck',
      '• Browser',
      '',
    ]);
  });

  test('skills loaded before the pages the host holds still count', async () => {
    const host = makeHost({
      messages: [{ id: 'm9', type: 'user', text: 'hi' }],
      pages: [
        [{ id: 'm5', type: 'assistant', content: [call('deck')] }],
        [{ id: 'm1', type: 'skill', skill: 'rex' }],
      ],
    });
    const setup = await host.mount();
    expect(host.calls.pages).toEqual([
      { sessionID: 's1', limit: 200, order: 'desc' },
      { sessionID: 's1', limit: 200, cursor: '1' },
    ]);
    expect(lines(setup.captureCharFrame()).slice(1, 3)).toEqual(['• deck', '• rex']);
  });

  test('reading older pages stops at the last finished compaction', async () => {
    const host = makeHost({
      pages: [
        [
          { id: 'm5', type: 'assistant', content: [call('apple', 'running')] },
          { id: 'm4', type: 'compaction', status: 'completed' },
          { id: 'm3', type: 'assistant', content: [call('deck')] },
        ],
        [{ id: 'm1', type: 'skill', skill: 'rex' }],
      ],
    });
    const setup = await host.mount();
    expect(host.calls.pages).toHaveLength(1);
    expect(lines(setup.captureCharFrame()).slice(1, 3)).toEqual([
      '• apple-design             Loading',
      '• deck',
    ]);
  });

  test('a permission that denies a skill leaves it to be asked for', async () => {
    const host = makeHost({
      agentRules: [{ action: 'skill', resource: 'deck', effect: 'deny' }],
    });
    const setup = await host.mount();
    expect(lines(setup.captureCharFrame()).slice(3, 5)).toEqual(['• Browser', '• deck']);
  });

  test('closed, the header counts them, as MCP does', async () => {
    const host = makeHost({ messages: [{ id: 'm2', type: 'assistant', content: [call('rex')] }] });
    const setup = await host.mount();
    await setup.mockMouse.click(2, 0);
    await setup.renderOnce();
    expect(lines(setup.captureCharFrame()).slice(0, 2)).toEqual([
      '▶ Skills (1 loaded, 2 available)',
      '',
    ]);
  });

  test('two skills or fewer are always open, with no toggle', async () => {
    const host = makeHost({ skills: SKILLS.slice(0, 2) });
    const setup = await host.mount();
    await setup.mockMouse.click(0, 0);
    await setup.renderOnce();
    expect(lines(setup.captureCharFrame()).slice(0, 3)).toEqual(['Skills', '• deck', '• rex']);
  });

  test('no skills, or none read yet: no section, and the host is asked to read them', async () => {
    const none = makeHost({ skills: [] });
    expect(lines((await none.mount()).captureCharFrame())[0]).toBe('');
    expect(none.calls.skillSync).toBe(0);

    const unread = makeHost({ unread: true });
    expect(lines((await unread.mount()).captureCharFrame())[0]).toBe('');
    expect(unread.calls.skillSync).toBeGreaterThan(0);
  });

  test('each skill has a token estimate, in a column that lines up', async () => {
    const skills = [
      {
        id: 'deck',
        name: 'deck',
        description: 'd',
        path: '/s/deck/SKILL.md',
        content: 'x'.repeat(8000),
      },
      {
        id: 'rex',
        name: 'rex',
        description: 'r',
        path: '/s/rex/SKILL.md',
        content: 'x'.repeat(400),
      },
      // An empty text: a skill whose body loads only when it is, with nothing to count.
      { id: 'apple', name: 'apple', description: 'a', path: 'skill://apple', content: '' },
    ];
    const host = makeHost({
      skills,
      messages: [{ id: 'm2', type: 'assistant', content: [call('rex')] }],
    });
    const setup = await host.mount();
    expect(lines(setup.captureCharFrame()).slice(1, 4)).toEqual([
      '• rex                         ~163',
      '• apple',
      '• deck                       ~2.1k',
    ]);
  });

  test('the state shows in the dot and the name, with words only for a load under way or failed', async () => {
    const skills = [
      { id: 'deck', name: 'deck', description: 'd' },
      { id: 'rex', name: 'rex', description: 'r' },
      { id: 'apple', name: 'apple', description: 'a' },
      { id: 'zed', name: 'zed', description: 'z' },
      { id: 'browser', name: 'Browser' },
    ];
    const host = makeHost({
      skills,
      messages: [
        {
          id: 'm2',
          type: 'assistant',
          content: [call('rex'), call('apple', 'running'), call('zed', 'error')],
        },
      ],
    });
    const setup = await host.mount();
    expect(lines(setup.captureCharFrame()).slice(1, 6)).toEqual([
      '• apple                    Loading',
      '• rex',
      '• zed                        Error',
      '• deck',
      '• Browser',
    ]);
    const spans = setup.captureSpans().lines;
    const style = (row: number, text: string) => {
      const span = spans[row]!.spans.find((s) => s.text.trim() === text)!;
      return { fg: span.fg.toInts().slice(0, 3).join(','), bold: (span.attributes & 1) === 1 };
    };
    // Loaded: green dot, bold name. Available: grey dot, plain name. Left to the user: dim name.
    expect(style(2, '•').fg).toBe('0,255,0');
    expect(style(2, 'rex')).toEqual({ fg: '255,255,255', bold: true });
    expect(style(4, '•').fg).toBe('136,136,136');
    expect(style(4, 'deck')).toEqual({ fg: '255,255,255', bold: false });
    expect(style(5, 'Browser')).toEqual({ fg: '136,136,136', bold: false });
    expect(style(1, 'Loading').fg).toBe('255,255,0');
    expect(style(3, 'Error').fg).toBe('255,0,0');
  });

  test("a session without an agent runs the default one, with that agent's rules", async () => {
    const host = makeHost({
      noAgent: true,
      agentRules: [{ action: 'skill', resource: 'deck', effect: 'deny' }],
    });
    const setup = await host.mount();
    expect(lines(setup.captureCharFrame()).slice(3, 5)).toEqual(['• Browser', '• deck']);
  });

  test("another session's older loads do not show while this one's are read", async () => {
    const [sessionID, setSessionID] = createSignal('s1');
    const host = makeHost({
      pages: [[{ id: 'm1', type: 'skill', skill: 'rex' }]],
      pendingSessions: ['s2'],
    });
    const setup = await host.mount(12, sessionID);
    expect(lines(setup.captureCharFrame())[1]).toBe('• rex');
    setSessionID('s2');
    await setup.renderOnce();
    expect(lines(setup.captureCharFrame()).slice(1, 3)).toEqual(['• apple-design', '• deck']);
  });

  test('cleanup removes the section', () => {
    const host = makeHost();
    host.cleanup();
    expect(host.calls.unregistered).toBe(1);
  });
});

describe('olderMessages', () => {
  const page = (id: string) => ({ id, type: 'skill', skill: id });
  const contextOf = (list: (input: { cursor?: string }) => Promise<unknown>) =>
    ({ client: { message: { list } } }) as never;

  test('stops between pages once the section shows another session', async () => {
    let asked = 0;
    let current = true;
    const context = contextOf(async () => {
      asked += 1;
      current = false;
      return { data: [page(`m${asked}`)], cursor: { next: 'more' } };
    });
    const read = await olderMessages(context, 's1', () => current);
    expect(asked).toBe(1);
    expect(read).toEqual({ sessionID: 's1', messages: [page('m1')], failed: false });
  });

  test('a failed read keeps what came before it, and says so', async () => {
    const context = contextOf(async (input) => {
      if (input.cursor) {
        throw new Error('offline');
      }
      return { data: [page('m2')], cursor: { next: 'more' } };
    });
    expect(await olderMessages(context, 's1')).toEqual({
      sessionID: 's1',
      messages: [page('m2')],
      failed: true,
    });
  });
});
