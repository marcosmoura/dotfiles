import { afterEach, describe, expect, test } from 'bun:test';

import { BoxRenderable, RGBA, ScrollBoxRenderable, TextRenderable } from '@opentui/core';
import type { JSX } from 'solid-js';

// OpenTUI's Bun plugin compiles the plugin's JSX with Solid's reactive transform and swaps Solid's
// server build for the client one, as the host does. It only applies to modules loaded after it,
// so everything that touches Solid is imported dynamically.
const { ensureSolidTransformPlugin } = await import('@opentui/solid/bun-plugin');
ensureSolidTransformPlugin();
const { testRender } = await import('@opentui/solid');
const { PluginContextProvider } = await import('@opencode/plugin/tui');
const { createComponent } = await import('solid-js');
const { createStore, produce } = await import('solid-js/store');
const { registerPromptsSidebar } = await import('../src/prompts-view.js');

type Setup = Awaited<ReturnType<typeof testRender>>;

const user = (n: number) => ({ id: `u${n}`, type: 'user', text: `prompt ${n}` });
const answer = (n: number) => ({ id: `a${n}`, type: 'assistant' });
/** `count` turns of a prompt and its answer. */
const turns = (count: number) =>
  Array.from({ length: count }, (_, i) => [user(i + 1), answer(i + 1)]).flat();

function makeHost(
  messages: unknown[],
  options: { route?: unknown; list?: () => unknown[]; dispatch?: (id: string) => void } = {},
) {
  const frames = new Set<() => Promise<void>>();
  const toasts: string[] = [];
  const dispatched: string[] = [];
  let render: ((props: { sessionID: string }) => JSX.Element) | undefined;
  let setup: Setup | undefined;
  let unregistered = 0;

  const context = {
    theme: {
      text: { base: '#ffffff', muted: '#888888', faint: '#444444' },
      background: { raised: { high: RGBA.fromHex('#222222') } },
    },
    storage: {
      store: <T extends object>(_key: string, input: { initial: T }) => {
        const [state, setState] = createStore(input.initial);
        return [state, (update: (draft: T) => void) => setState(produce(update))] as const;
      },
    },
    // The frame hooks are the test's; the tree is the test renderer's once mounted.
    renderer: {
      get root() {
        return setup!.renderer.root;
      },
      setFrameCallback: (callback: () => Promise<void>) => void frames.add(callback),
      removeFrameCallback: (callback: () => Promise<void>) => void frames.delete(callback),
      requestRender: () => {},
    },
    ui: {
      router: { current: () => options.route ?? { type: 'session', sessionID: 's1' } },
      toast: { show: (input: { message: string }) => void toasts.push(input.message) },
      slot: (input: { append: string; render: (props: { sessionID: string }) => JSX.Element }) => {
        expect(input.append).toBe('sidebar.content');
        render = input.render;
        return () => void (unregistered += 1);
      },
    },
    keymap: {
      dispatch: (id: string) => {
        dispatched.push(id);
        options.dispatch?.(id);
      },
    },
    data: { session: { message: { list: options.list ?? (() => messages) } } },
  };
  const cleanup = registerPromptsSidebar(context as never);

  return {
    toasts,
    dispatched,
    frames,
    cleanup,
    unregistered: () => unregistered,
    mount: async (width = 30, height = 14) => {
      setup = await testRender(
        () =>
          createComponent(PluginContextProvider, {
            value: context as never,
            get children() {
              return render!({ sessionID: 's1' });
            },
          }),
        { width, height },
      );
      mounted.push(setup);
      // The rows size themselves after the first layout pass.
      await setup.renderOnce();
      await setup.flush();
      await setup.renderOnce();
      return setup;
    },
    /** A click on the rail's row `row` (the header is row 0). */
    mockClick: async (row: number) => {
      await setup!.mockMouse.click(4, row);
    },
    frame: async () => {
      for (const callback of frames) {
        await callback();
      }
      await setup!.renderOnce();
    },
  };
}

const mounted: Setup[] = [];
afterEach(() => {
  for (const setup of mounted.splice(0)) {
    setup.renderer.destroy();
  }
});

const lines = (setup: Setup) =>
  setup
    .captureCharFrame()
    .split('\n')
    .map((line) => line.trimEnd());

/** A transcript beside the sidebar: a scroll box with a row of 3 lines per message. */
function transcriptIn(setup: Setup, messages: { id: string }[]) {
  const ctx = setup.renderer;
  const scroll = new ScrollBoxRenderable(ctx, {
    position: 'absolute',
    top: 0,
    left: 40,
    height: 6,
  });
  mountRows(setup, scroll, messages);
  ctx.root.add(scroll);
  return scroll;
}

/** Rows for `messages`, put in front of the rows already in the scroll box when `first`. */
function mountRows(
  setup: Setup,
  scroll: ScrollBoxRenderable,
  messages: { id: string }[],
  first = false,
) {
  messages.forEach((m, index) => {
    const row = new BoxRenderable(setup.renderer, { id: m.id, height: 3, flexShrink: 0 });
    row.add(new TextRenderable(setup.renderer, { content: m.id }));
    scroll.add(row, first ? index : undefined);
  });
}

describe('prompts sidebar', () => {
  test('an empty session says so', async () => {
    const host = makeHost([]);
    const setup = await host.mount();
    expect(lines(setup).slice(0, 2)).toEqual(['▼ Prompts 0', 'no prompts yet']);
  });

  test('opened, a window of eight around the prompt being read, with how many are outside it', async () => {
    const messages = turns(12);
    const host = makeHost(messages);
    const setup = await host.mount(60, 14);
    // Nothing read yet: the window starts at the first prompt.
    expect(lines(setup).slice(0, 11)).toEqual([
      '▼ Prompts 12',
      '─ prompt 1',
      '─ prompt 2',
      '─ prompt 3',
      '─ prompt 4',
      '─ prompt 5',
      '─ prompt 6',
      '─ prompt 7',
      '─ prompt 8',
      '+4 later',
      '',
    ]);

    const scroll = transcriptIn(setup, messages);
    // Prompt 9's row at the top of the view: it is read, and the window follows it.
    scroll.scrollTo(16 * 3);
    await setup.renderOnce();
    await host.frame();
    await setup.renderOnce();
    expect(
      lines(setup)
        .slice(0, 11)
        .map((line) => line.slice(0, 30).trimEnd()),
    ).toEqual([
      '▼ Prompts 12',
      '+4 earlier',
      '─ prompt 5',
      '─ prompt 6',
      '─ prompt 7',
      '─ prompt 8',
      '━ prompt 9',
      '─ prompt 10',
      '─ prompt 11',
      '─ prompt 12',
      '',
    ]);
  });

  test('a click on a prompt scrolls the transcript to it; the header closes the rail to it', async () => {
    const messages = turns(4);
    const host = makeHost(messages);
    const setup = await host.mount(60, 14);
    const scroll = transcriptIn(setup, messages);
    await setup.renderOnce();
    await host.frame();
    expect(lines(setup)[1]!.slice(0, 30).trimEnd()).toBe('━ prompt 1');

    // Prompt 3's row: the third line of the rail. This host takes no steps, so the jump ends
    // with a plain scroll once its step moved nothing.
    await setup.mockMouse.click(4, 3);
    for (let i = 0; i < 10; i += 1) {
      await host.frame();
    }
    expect(scroll.scrollTop).toBe(12);
    expect(lines(setup)[3]!.slice(0, 30).trimEnd()).toBe('━ prompt 3');

    await setup.mockMouse.click(2, 0);
    await setup.renderOnce();
    expect(
      lines(setup)
        .slice(0, 3)
        .map((line) => line.slice(0, 30).trimEnd()),
    ).toEqual(['▶ Prompts 4', '━ prompt 3', '']);
  });

  /**
   * A host that steps as OpenCode's own previous/next prompt keys do: it mounts every row first,
   * then brings the prompt before or after the one it is at to the top of the view.
   */
  const stepper = (messages: { id: string; type: string }[], start?: number) => {
    const prompts = messages.filter((m) => m.type === 'user').map((m) => m.id);
    let scroll: ScrollBoxRenderable | undefined;
    // Where the host's steps start from: the last prompt, or past it inside the last turn.
    let at = start ?? prompts.length - 1;
    let mountAll = () => {};
    return {
      attach: (box: ScrollBoxRenderable, mount: () => void) => {
        scroll = box;
        mountAll = mount;
      },
      dispatch: (id: string) => {
        mountAll();
        mountAll = () => {};
        at = Math.max(0, Math.min(prompts.length - 1, at + (id.endsWith('previous') ? -1 : 1)));
        scroll!.scrollChildIntoView(prompts[at]!, { align: 'start' });
      },
      at: () => prompts[at],
    };
  };

  test("a prompt whose row is not mounted: the host's own steps mount the rows and reach it", async () => {
    const messages = turns(4);
    const host = stepper(messages);
    const h = makeHost(messages, { dispatch: host.dispatch });
    const setup = await h.mount(60, 14);
    // As the host opens a long session: only the newest rows are mounted.
    const scroll = transcriptIn(setup, messages.slice(4));
    host.attach(scroll, () => mountRows(setup, scroll, messages.slice(0, 4), true));
    await setup.renderOnce();
    await h.frame();

    await setup.mockMouse.click(4, 1);
    for (let i = 0; i < 30; i += 1) {
      await h.frame();
    }
    // Three steps back from prompt 4, and the host is at prompt 1 as its own keys would leave it.
    expect(h.dispatched).toEqual([
      'session.message.user.previous',
      'session.message.user.previous',
      'session.message.user.previous',
    ]);
    expect(host.at()).toBe('u1');
    expect(scroll.scrollTop).toBe(0);
    expect(lines(setup)[1]!.slice(0, 30).trimEnd()).toBe('━ prompt 1');
  });

  test('a click on the prompt being read takes the view back to it when its row is not mounted', async () => {
    const messages = turns(2);
    // The view is inside the last turn, below its prompt: the host's previous step goes to it.
    const host = stepper(messages, 2);
    const h = makeHost(messages, { dispatch: host.dispatch });
    const setup = await h.mount(60, 14);
    // A long last turn: only its answer's later rows are mounted, not its prompt's.
    const tail = [1, 2, 3].map((n) => ({ id: `session-part:a2:p${n}` }));
    const scroll = transcriptIn(setup, tail);
    host.attach(scroll, () => mountRows(setup, scroll, messages, true));
    await setup.renderOnce();
    await h.frame();
    expect(lines(setup)[2]!.slice(0, 30).trimEnd()).toBe('━ prompt 2');

    await h.mockClick(2);
    for (let i = 0; i < 20; i += 1) {
      await h.frame();
    }
    expect(h.dispatched).toEqual(['session.message.user.previous']);
    expect(host.at()).toBe('u2');
    expect(lines(setup)[2]!.slice(0, 30).trimEnd()).toBe('━ prompt 2');
    expect(scroll.scrollTop).toBe(6);
  });

  test('a step that moves nothing ends the jump with a plain scroll', async () => {
    const messages = turns(4);
    const h = makeHost(messages);
    const setup = await h.mount(60, 14);
    const scroll = transcriptIn(setup, messages);
    scroll.scrollTo(18);
    await setup.renderOnce();
    await h.mockClick(1);
    for (let i = 0; i < 20; i += 1) {
      await h.frame();
    }
    expect(h.dispatched).toEqual(['session.message.user.previous']);
    expect(scroll.scrollTop).toBe(0);
  });

  test('a host command that throws ends only the jump', async () => {
    const messages = turns(4);
    const h = makeHost(messages, {
      dispatch: () => {
        throw new Error('no such command');
      },
    });
    const setup = await h.mount(60, 14);
    const scroll = transcriptIn(setup, messages);
    scroll.scrollTo(18);
    await setup.renderOnce();
    await h.mockClick(1);
    await h.frame();
    await h.frame();
    expect(scroll.scrollTop).toBe(0);
    expect(h.toasts).toEqual([]);
    expect(lines(setup)[1]!.slice(0, 30).trimEnd()).toBe('━ prompt 1');
  });

  test('a jump that ends at the bottom gives the view back to the newest row', async () => {
    const messages = turns(4);
    const host = stepper(messages);
    const h = makeHost(messages, { dispatch: host.dispatch });
    const setup = await h.mount(60, 14);
    const scroll = transcriptIn(setup, messages);
    host.attach(scroll, () => {});
    scroll.stickyScroll = true;
    scroll.scrollTo(scroll.scrollHeight);
    await setup.renderOnce();
    await h.frame();
    // The last prompt is already the one being read, near the bottom: nothing to move.
    await h.mockClick(4);
    for (let i = 0; i < 10; i += 1) {
      await h.frame();
    }
    expect(scroll.stickyScroll).toBe(true);
  });

  test('a failure stops following the transcript with one warning', async () => {
    let calls = 0;
    const host = makeHost([], {
      list: () => {
        calls += 1;
        if (calls > 1) {
          throw new Error('changed');
        }
        return [];
      },
    });
    await host.mount();
    await host.frame();
    await host.frame();
    expect(host.toasts).toEqual(['The prompt rail stopped following the transcript: changed']);
  });

  test('cleanup removes the section and the frame hook', () => {
    const host = makeHost([]);
    expect(host.frames.size).toBe(1);
    host.cleanup();
    expect(host.frames.size).toBe(0);
    expect(host.unregistered()).toBe(1);
  });
});
