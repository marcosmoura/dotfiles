import { afterEach, describe, expect, test } from 'bun:test';

import {
  BoxRenderable,
  TextNodeRenderable,
  TextRenderable,
  type RenderContext,
  type TextNodeOptions,
} from '@opentui/core';
import { createTestRenderer, type TestRendererSetup } from '@opentui/core/testing';

import {
  formatStamp,
  stampTranscript,
  unstampTranscript,
  type StampMessage,
} from '../src/timestamps.js';

const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 11, day, hour, minute).getTime();
const NOW = at(12, 18);

const MESSAGES: StampMessage[] = [
  { id: 'u1', type: 'user', time: { created: at(12, 10) } },
  // A turn of two steps: the footer follows the last one, and shows when it finished.
  {
    id: 'a1',
    type: 'assistant',
    agent: 'build',
    time: { created: at(12, 10), completed: at(12, 10, 3) },
  },
  {
    id: 'a1b',
    type: 'assistant',
    agent: 'build',
    time: { created: at(12, 10, 3), completed: at(12, 10, 5) },
  },
  { id: 'u2', type: 'user', time: { created: at(11, 9, 30) } },
  // Still answering: no finish time yet.
  { id: 'a2', type: 'assistant', agent: 'build', time: { created: at(11, 9, 30) } },
];

/** OpenCode draws with its own copy of OpenTUI: these stand for its classes. */
class HostText extends TextRenderable {}
/** OpenCode's Solid renderer draws a span with a class that takes the render context first. */
class HostSpan extends TextNodeRenderable {
  constructor(_ctx: RenderContext, options: TextNodeOptions) {
    super(options);
  }
}

const mounted: TestRendererSetup[] = [];
afterEach(() => {
  for (const setup of mounted.splice(0)) {
    setup.renderer.destroy();
  }
});

/**
 * A transcript laid out as OpenCode 2.5.0 draws one: a box per row, the first row of a message
 * with the message's ID, its other part rows with `session-part:<message>:<part>`, and the answer's
 * footer in a row of its own whose text starts with the agent.
 */
async function transcript() {
  const setup = await createTestRenderer({ width: 50, height: 20 });
  mounted.push(setup);
  const ctx = setup.renderer;
  const row = (id?: string) =>
    new BoxRenderable(ctx, { ...(id ? { id } : {}), marginTop: 1, flexShrink: 0 });
  const text = (content: string) => new HostText(ctx, { content });
  const list = new BoxRenderable(ctx, { flexDirection: 'column' });

  const user = (id: string, body: string) => {
    const r = row(id);
    const box = new BoxRenderable(ctx, { border: ['left'], paddingLeft: 1 });
    box.add(text(body));
    r.add(box);
    return r;
  };
  const footer = (agent: string, runs = [' · Opus 5.5', ' · 5s']) => {
    const r = row();
    const box = new BoxRenderable(ctx, { paddingLeft: 3 });
    const line = new HostText(ctx, {});
    for (const part of [agent, ...runs]) {
      const node = new HostSpan(ctx, {});
      node.add(part);
      line.add(node);
    }
    box.add(line);
    r.add(box);
    return r;
  };
  const part = (id: string, body: string) => {
    const r = row(id);
    r.add(text(body));
    return r;
  };

  list.add(user('u1', 'hello'));
  list.add(part('a1', 'Build the thing'));
  list.add(part('session-part:a1:p2', 'Reading.'));
  list.add(part('a1b', 'Done.'));
  list.add(footer('Build'));
  list.add(user('u2', 'again'));
  list.add(part('a2', 'working'));
  list.add(footer('Build'));
  ctx.root.add(list);

  const stamp = (now = NOW, messages = MESSAGES) =>
    stampTranscript(ctx.root, messages, { ctx, now, fg: '#888888' });
  const frame = async () => {
    await setup.renderOnce();
    return setup
      .captureCharFrame()
      .split('\n')
      .map((line) => line.trimEnd())
      .filter(Boolean);
  };
  /** A span the host turns on after the footer was drawn, as Solid adds it: at the end. */
  const span = (text: string) => {
    const node = new HostSpan(ctx, {});
    node.add(text);
    return node;
  };
  return { setup, list, row, user, part, footer, span, stamp, frame };
}

describe('formatStamp', () => {
  test('today is the time only; another day adds the date, another year the year', () => {
    const time = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { timeStyle: 'short' });
    expect(formatStamp(at(12, 10, 5), NOW)).toBe(time(at(12, 10, 5)));
    expect(formatStamp(at(11, 9, 30), NOW)).toMatch(new RegExp(`^Dec 11, ${time(at(11, 9, 30))}$`));
    expect(formatStamp(new Date(2025, 0, 2, 8).getTime(), NOW)).toMatch(/^Jan 2, 2025, /);
  });
});

describe('stampTranscript', () => {
  test('puts the send time above a user message and the finish time at the end of the footer', async () => {
    const { stamp, frame } = await transcript();
    expect(stamp()).toBe(true);
    const lines = await frame();
    expect(lines).toEqual([
      formatStamp(at(12, 10), NOW),
      '│ hello',
      'Build the thing',
      'Reading.',
      'Done.',
      `   Build · Opus 5.5 · 5s · ${formatStamp(at(12, 10, 5), NOW)}`,
      formatStamp(at(11, 9, 30), NOW),
      '│ again',
      'working',
      // An answer still running has no finish time.
      '   Build · Opus 5.5 · 5s',
    ]);
  });

  test("makes its nodes with the host's own classes", async () => {
    const { stamp, list } = await transcript();
    stamp();
    const [userRow, , , , footerRow] = list.getChildren();
    expect(userRow!.getChildren()[0]).toBeInstanceOf(HostText);
    const footer = footerRow!.getChildren()[0]!.getChildren()[0] as HostText;
    expect(footer.getTextChildren().at(-1)).toBeInstanceOf(HostSpan);
  });

  test('does nothing more on the next frame, and follows a change of day', async () => {
    const { stamp, frame } = await transcript();
    stamp();
    const first = await frame();
    expect(stamp()).toBe(false);
    expect(await frame()).toEqual(first);

    const tomorrow = at(13, 9);
    expect(stamp(tomorrow)).toBe(true);
    const lines = await frame();
    expect(lines[0]).toBe(formatStamp(at(12, 10), tomorrow));
    expect(lines[0]).toMatch(/^Dec 12, /);
    expect(lines.filter((line) => line.includes('Dec 12,'))).toHaveLength(2);
  });

  test('stamps a row the host mounted again', async () => {
    const { stamp, frame, list, user } = await transcript();
    stamp();
    const old = list.getChildren()[0]!;
    list.remove(old);
    old.destroyRecursively();
    list.add(user('u1', 'hello'), 0);
    expect(stamp()).toBe(true);
    const lines = await frame();
    expect(lines.slice(0, 2)).toEqual([formatStamp(at(12, 10), NOW), '│ hello']);
  });

  test('leaves rows of other messages and text that only looks like a footer alone', async () => {
    const { setup, stamp, frame } = await transcript();
    // A user message the list does not know.
    const ctx = setup.renderer;
    const stray = new BoxRenderable(ctx, { id: 'u9', marginTop: 1 });
    stray.add(new HostText(ctx, { content: 'stray' }));
    ctx.root.add(stray);
    stamp();
    const lines = await frame();
    expect(lines.at(-1)).toBe('stray');
    expect(lines.filter((line) => line.includes('Build · Opus'))).toHaveLength(2);
  });

  test('keeps the time last when the host adds a run to the footer after it', async () => {
    const { list, span, stamp, frame } = await transcript();
    stamp();
    const footer = list.getChildren()[4]!.getChildren()[0]!.getChildren()[0] as HostText;
    footer.add(span(' · 812.0 tok/s'));
    expect(stamp()).toBe(true);
    expect((await frame())[5]).toBe(
      `   Build · Opus 5.5 · 5s · 812.0 tok/s · ${formatStamp(at(12, 10, 5), NOW)}`,
    );
    expect(stamp()).toBe(false);
  });

  test('finds the footer of a hyphenated agent, a narrow one, and an interrupted one', async () => {
    const { list, part, footer, stamp, frame } = await transcript();
    for (const child of list.getChildren().slice()) {
      list.remove(child);
      child.destroyRecursively();
    }
    const done = { created: at(12, 11), completed: at(12, 11, 1) };
    list.add(part('r1', 'review'));
    list.add(footer('Code-Reviewer'));
    list.add(part('r2', 'short'));
    // Narrower than 28 columns, the footer is the agent alone.
    list.add(footer('Build', []));
    list.add(part('r3', 'stopped'));
    list.add(footer('Build', [' · Opus 5.5', ' · interrupted']));
    expect(
      stamp(NOW, [
        { id: 'r1', type: 'assistant', agent: 'code-reviewer', time: done },
        { id: 'r2', type: 'assistant', agent: 'build', time: done },
        { id: 'r3', type: 'assistant', agent: 'build', time: done },
      ]),
    ).toBe(true);
    const time = formatStamp(at(12, 11, 1), NOW);
    expect((await frame()).filter((line) => line.startsWith('   '))).toEqual([
      `   Code-Reviewer · Opus 5.5 · 5s · ${time}`,
      `   Build · ${time}`,
      `   Build · Opus 5.5 · interrupted · ${time}`,
    ]);
  });

  test('takes a line off a row the host gave to no message', async () => {
    const { list, stamp, frame } = await transcript();
    stamp();
    // The host reuses the box and clears its id when the message's text goes blank.
    list.getChildren()[0]!.id = 'renderable-reused';
    expect(stamp()).toBe(true);
    expect((await frame())[0]).toBe('│ hello');
  });

  test('unstampTranscript takes every time away again', async () => {
    const { setup, stamp, frame } = await transcript();
    const before = await frame();
    stamp();
    expect(unstampTranscript(setup.renderer.root)).toBe(true);
    expect(await frame()).toEqual(before);
    expect(unstampTranscript(setup.renderer.root)).toBe(false);
  });
});
