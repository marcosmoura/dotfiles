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

/** IDs that sort in the order the messages were sent, as OpenCode's do. */
const id = (n: number, part: 'user' | 'answer') =>
  `msg_${String(n).padStart(3, '0')}${part === 'user' ? 'a' : 'b'}`;
const user = (n: number) => ({ id: id(n, 'user'), type: 'user', text: `prompt ${n}` });
const answer = (n: number) => ({ id: id(n, 'answer'), type: 'assistant' });
/** `count` turns of a prompt and its answer. */
const turns = (count: number) =>
  Array.from({ length: count }, (_, i) => [user(i + 1), answer(i + 1)]).flat();

function makeHost(
  messages: unknown[],
  options: {
    route?: unknown | (() => unknown);
    dispatch?: (id: string) => void;
    /** The session as the host has it: its revert, when one is staged. */
    session?: unknown;
    pending?: unknown[];
    /** The render tree stops being what the rail knows, after the first `n` reads. */
    breaksAfter?: number;
  } = {},
) {
  const frames = new Set<() => Promise<void>>();
  const toasts: string[] = [];
  const dispatched: string[] = [];
  let render: ((props: { sessionID: string }) => JSX.Element) | undefined;
  let setup: Setup | undefined;
  let unregistered = 0;
  let reads = 0;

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
        reads += 1;
        if (options.breaksAfter !== undefined && reads > options.breaksAfter) {
          throw new Error('changed');
        }
        return setup!.renderer.root;
      },
      setFrameCallback: (callback: () => Promise<void>) => void frames.add(callback),
      removeFrameCallback: (callback: () => Promise<void>) => void frames.delete(callback),
      requestRender: () => {},
    },
    ui: {
      router: {
        current: () =>
          (typeof options.route === 'function' ? options.route() : options.route) ?? {
            type: 'session',
            sessionID: 's1',
          },
      },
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
    data: {
      session: {
        get: () => options.session,
        message: { list: () => messages },
        pending: { list: () => options.pending ?? [], sync: async () => {} },
      },
    },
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
function transcriptIn(setup: Setup, messages: { id: string }[], height = 6) {
  const ctx = setup.renderer;
  const scroll = new ScrollBoxRenderable(ctx, {
    position: 'absolute',
    top: 0,
    left: 40,
    height,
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
    // Nothing read yet: the window ends at the newest prompt.
    expect(lines(setup).slice(0, 11)).toEqual([
      '▼ Prompts 12',
      '+4 earlier',
      '─ prompt 5',
      '─ prompt 6',
      '─ prompt 7',
      '─ prompt 8',
      '─ prompt 9',
      '─ prompt 10',
      '─ prompt 11',
      '─ prompt 12',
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

  test('lists the prompts in the order they were sent, whatever order the host hands them in', async () => {
    // OpenCode hands a session's messages over newest first.
    const host = makeHost(turns(3).reverse());
    const setup = await host.mount();
    expect(lines(setup).slice(0, 4)).toEqual([
      '▼ Prompts 3',
      '─ prompt 1',
      '─ prompt 2',
      '─ prompt 3',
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

    // Prompt 3's row: the third line of the rail. Mounted, so scrolled to at once.
    await setup.mockMouse.click(4, 3);
    await host.frame();
    await host.frame();
    expect(host.dispatched).toEqual([]);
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
    // One step back: it mounts every row, and prompt 1's row is then scrolled to at once.
    expect(h.dispatched).toEqual(['session.message.user.previous']);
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
    const tail = [1, 2, 3].map((n) => ({ id: `session-part:${id(2, 'answer')}:p${n}` }));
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
    expect(host.at()).toBe(id(2, 'user'));
    expect(lines(setup)[2]!.slice(0, 30).trimEnd()).toBe('━ prompt 2');
    expect(scroll.scrollTop).toBe(6);
  });

  test('the prompt a jump went to keeps the tick until the view moves', async () => {
    const messages = turns(5);
    const host = stepper(messages);
    const h = makeHost(messages, { dispatch: host.dispatch });
    const setup = await h.mount(60, 16);
    // Turns of 6 lines in a 14-line view: the prompt after a jump's shows in the top half.
    const scroll = transcriptIn(setup, messages, 14);
    host.attach(scroll, () => {});
    scroll.scrollTo(16);
    await setup.renderOnce();
    await h.frame();
    expect(lines(setup)[5]!.slice(0, 30).trimEnd()).toBe('━ prompt 5');

    await h.mockClick(2);
    for (let i = 0; i < 30; i += 1) {
      await h.frame();
    }
    expect(scroll.scrollTop).toBe(6);
    expect(lines(setup)[2]!.slice(0, 30).trimEnd()).toBe('━ prompt 2');

    // The reader moves on: the tick follows the view again.
    scroll.scrollTo(7);
    await h.frame();
    await h.frame();
    expect(lines(setup)[3]!.slice(0, 30).trimEnd()).toBe('━ prompt 3');
  });

  test('a jump belongs to its session', async () => {
    const messages = turns(4);
    let route: unknown = { type: 'session', sessionID: 's1' };
    const h = makeHost(messages, { route: () => route });
    const setup = await h.mount(60, 14);
    // Prompt 1's row is not mounted: the jump asks the host for a step, which takes a while.
    const scroll = transcriptIn(setup, messages.slice(4));
    await setup.renderOnce();
    scroll.scrollTo(6);
    scroll.stickyScroll = true;
    await h.mockClick(1);
    await h.frame();
    expect(h.dispatched).toHaveLength(1);
    route = { type: 'session', sessionID: 's2' };
    for (let i = 0; i < 20; i += 1) {
      await h.frame();
    }
    // Nothing more for the old session's jump, and the other session's view is left as it was.
    expect(h.dispatched).toHaveLength(1);
    expect(scroll.stickyScroll).toBe(true);
    expect(scroll.scrollTop).toBe(6);
  });

  test('a step that moves nothing ends the jump', async () => {
    const messages = turns(4);
    const h = makeHost(messages);
    const setup = await h.mount(60, 14);
    // Only the later rows mounted, and a host whose step mounts nothing more.
    transcriptIn(setup, messages.slice(4));
    await setup.renderOnce();
    await h.mockClick(1);
    for (let i = 0; i < 20; i += 1) {
      await h.frame();
    }
    expect(h.dispatched).toEqual(['session.message.user.previous']);
  });

  test('a jump that never arrives ends after its frames', async () => {
    const messages = turns(4);
    let flip = false;
    let scroll: ScrollBoxRenderable | undefined;
    // A host that steps between the mounted prompts and never mounts the one asked for.
    const h = makeHost(messages, {
      dispatch: () => {
        flip = !flip;
        scroll!.scrollChildIntoView(id(flip ? 3 : 4, 'user'), { align: 'start' });
      },
    });
    const setup = await h.mount(60, 14);
    scroll = transcriptIn(setup, messages.slice(4));
    await setup.renderOnce();
    scroll.scrollTo(6);
    await h.mockClick(1);
    for (let i = 0; i < 700; i += 1) {
      await h.frame();
    }
    const asked = h.dispatched.length;
    expect(asked).toBeGreaterThan(10);
    for (let i = 0; i < 20; i += 1) {
      await h.frame();
    }
    expect(h.dispatched).toHaveLength(asked);
  });

  test('the reader scrolling away during a jump ends it', async () => {
    const messages = turns(4);
    let scroll: ScrollBoxRenderable | undefined;
    // A host whose step takes a few frames; meanwhile the reader scrolls off any prompt.
    const h = makeHost(messages, { dispatch: () => scroll!.scrollTo(2) });
    const setup = await h.mount(60, 14);
    scroll = transcriptIn(setup, messages.slice(4));
    scroll.scrollTo(6);
    await setup.renderOnce();
    await h.mockClick(1);
    for (let i = 0; i < 20; i += 1) {
      await h.frame();
    }
    expect(h.dispatched).toEqual(['session.message.user.previous']);
    expect(scroll.scrollTop).toBe(2);
  });

  test('a host command that throws ends only the jump', async () => {
    const messages = turns(4);
    const h = makeHost(messages, {
      dispatch: () => {
        throw new Error('no such command');
      },
    });
    const setup = await h.mount(60, 14);
    const scroll = transcriptIn(setup, messages.slice(4));
    scroll.scrollTo(6);
    await setup.renderOnce();
    await h.mockClick(1);
    await h.frame();
    await h.frame();
    expect(h.dispatched).toHaveLength(1);
    expect(h.toasts).toEqual([]);
    // The rail still follows the view.
    scroll.scrollTo(0);
    await h.frame();
    expect(lines(setup)[3]!.slice(0, 30).trimEnd()).toBe('━ prompt 3');
  });

  test('a click that cannot move the view leaves following the newest row alone', async () => {
    const messages = turns(4);
    const h = makeHost(messages);
    const setup = await h.mount(60, 14);
    const scroll = transcriptIn(setup, messages);
    await setup.renderOnce();
    scroll.stickyScroll = true;
    scroll.scrollTo(scroll.scrollHeight);
    await setup.renderOnce();
    await h.frame();
    // The last prompt's row is near the bottom: it cannot come any higher.
    await h.mockClick(4);
    for (let i = 0; i < 5; i += 1) {
      await h.frame();
    }
    expect(scroll.stickyScroll).toBe(true);
  });

  test('a jump that moves the view leaves the bottom, as the host does', async () => {
    const messages = turns(4);
    const h = makeHost(messages);
    const setup = await h.mount(60, 14);
    const scroll = transcriptIn(setup, messages);
    await setup.renderOnce();
    scroll.stickyScroll = true;
    scroll.scrollTo(scroll.scrollHeight);
    await setup.renderOnce();
    await h.frame();
    await h.mockClick(1);
    await h.frame();
    expect(scroll.scrollTop).toBe(0);
    expect(scroll.stickyScroll).toBe(false);
  });

  test('prompts an undo went back over are left out', async () => {
    const messages = turns(4);
    const h = makeHost(messages, { session: { revert: { messageID: id(3, 'user') } } });
    const setup = await h.mount();
    expect(lines(setup).slice(0, 4)).toEqual(['▼ Prompts 2', '─ prompt 1', '─ prompt 2', '']);
  });

  test('prompts waiting for the running turn follow the sent ones', async () => {
    const pending = [
      { id: id(9, 'user'), type: 'user', delivery: 'queue', payload: { text: 'next  thing' } },
      // Already in the transcript: not listed twice.
      { id: id(2, 'user'), type: 'user', delivery: 'steer', payload: { text: 'prompt 2' } },
      { id: 'x', type: 'compaction' },
    ];
    const h = makeHost(turns(2), { pending });
    const setup = await h.mount();
    expect(lines(setup).slice(0, 5)).toEqual([
      '▼ Prompts 2 · 1 queued',
      '─ prompt 1',
      '─ prompt 2',
      '◌ next thing',
      '',
    ]);
    // Closed, the count stays in the header.
    await setup.mockMouse.click(2, 0);
    await setup.renderOnce();
    expect(lines(setup).slice(0, 3)).toEqual(['▶ Prompts 2 · 1 queued', '─ prompt 2', '']);
  });

  test('a prompt queued for the end of the turn is listed with the queue, not as sent', async () => {
    // OpenCode keeps a queued prompt in the session's messages too, and leaves it out of the
    // transcript.
    const queued = { id: id(3, 'user'), type: 'user', text: 'later' };
    const pending = [
      { id: queued.id, type: 'user', delivery: 'queue', payload: { text: 'later' } },
    ];
    const h = makeHost([...turns(2), queued], { pending });
    const setup = await h.mount();
    expect(lines(setup).slice(0, 5)).toEqual([
      '▼ Prompts 2 · 1 queued',
      '─ prompt 1',
      '─ prompt 2',
      '◌ later',
      '',
    ]);
  });

  test('a failure stops following the transcript with one warning, and the rail stays', async () => {
    const messages = turns(2);
    // The first frame reads the tree; the next one finds it changed.
    const h = makeHost(messages, { breaksAfter: 1 });
    const setup = await h.mount(60, 14);
    const scroll = transcriptIn(setup, messages);
    await setup.renderOnce();
    await h.frame();
    expect(lines(setup)[1]!.slice(0, 30).trimEnd()).toBe('━ prompt 1');
    scroll.scrollTo(3);
    await h.frame();
    await h.frame();
    expect(h.toasts).toEqual(['The prompt rail stopped following the transcript: changed']);
    // No prompt is marked any more, and a click goes nowhere.
    await setup.renderOnce();
    expect(lines(setup).some((line) => line.startsWith('━'))).toBe(false);
    await h.mockClick(1);
    await h.frame();
    expect(scroll.scrollTop).toBe(3);
    expect(h.dispatched).toEqual([]);
    // Closed, it shows the newest prompt when none is being read.
    await setup.mockMouse.click(2, 0);
    await setup.renderOnce();
    expect(
      lines(setup)
        .slice(0, 2)
        .map((l) => l.slice(0, 30).trimEnd()),
    ).toEqual(['▶ Prompts 2', '─ prompt 2']);
  });

  test('cleanup removes the section and the frame hook', () => {
    const host = makeHost([]);
    expect(host.frames.size).toBe(1);
    host.cleanup();
    expect(host.frames.size).toBe(0);
    expect(host.unregistered()).toBe(1);
  });
});
