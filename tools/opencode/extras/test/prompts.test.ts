import { afterEach, describe, expect, test } from 'bun:test';

import { BoxRenderable, ScrollBoxRenderable, TextRenderable } from '@opentui/core';
import { createTestRenderer, type TestRendererSetup } from '@opentui/core/testing';

import {
  clean,
  promptsOf,
  directionOf,
  isAtTop,
  readingOf,
  scrollToTop,
  transcriptOf,
  windowOf,
  type Node,
  type PromptMessage,
} from '../src/prompts.js';

const MESSAGES: PromptMessage[] = [
  { id: 'u1', type: 'user', text: 'first\n  prompt' },
  { id: 'a1', type: 'assistant' },
  // Images only: no prompt to list.
  { id: 'u2', type: 'user', text: '  ' },
  { id: 'u3', type: 'user', text: 'second' },
  { id: 'a3', type: 'assistant' },
  { id: 'u4', type: 'user', text: 'third' },
  { id: 'a4', type: 'assistant' },
];

const mounted: TestRendererSetup[] = [];
afterEach(() => {
  for (const setup of mounted.splice(0)) {
    setup.renderer.destroy();
  }
});

describe('prompts', () => {
  test('clean folds whitespace; promptsOf lists the user messages with text', () => {
    expect(clean('  a \n\t b  ')).toBe('a b');
    expect(promptsOf(MESSAGES)).toEqual([
      { id: 'u1', text: 'first prompt' },
      { id: 'u3', text: 'second' },
      { id: 'u4', text: 'third' },
    ]);
  });

  test('windowOf keeps the row near the middle and inside the list', () => {
    expect(windowOf(20, 10, 8)).toEqual([6, 14]);
    expect(windowOf(20, 0, 8)).toEqual([0, 8]);
    expect(windowOf(20, 19, 8)).toEqual([12, 20]);
    expect(windowOf(3, 1, 8)).toEqual([0, 3]);
    expect(windowOf(0, 0, 8)).toEqual([0, 0]);
  });
});

/**
 * A transcript laid out as OpenCode 2.5.0 draws one: rows of 4 lines in a scroll box 6 lines high,
 * the first row of a message with the message's ID, the others `session-part:<message>:<part>`.
 */
async function transcript(ids = ['u1', 'a1', 'session-part:a1:p2', 'u3', 'a3', 'u4', 'a4']) {
  const setup = await createTestRenderer({ width: 30, height: 8 });
  mounted.push(setup);
  const ctx = setup.renderer;
  const scroll = new ScrollBoxRenderable(ctx, { height: 6 });
  for (const id of ids) {
    const row = new BoxRenderable(ctx, { ...(id ? { id } : {}), height: 4, flexShrink: 0 });
    row.add(new TextRenderable(ctx, { content: id }));
    scroll.add(row);
  }
  ctx.root.add(scroll);
  await setup.renderOnce();
  const root = ctx.root as unknown as Node;
  const read = () => transcriptOf(root, MESSAGES)!;
  return { setup, scroll, root, read };
}

describe('transcriptOf and readingOf', () => {
  test('find the scroll box and its rows, and the prompt whose turn is at the top', async () => {
    const { scroll, setup, read } = await transcript();
    const t = read();
    expect(t.scroll).toBe(scroll as never);
    expect(t.rows.map((r) => [r.node.id, r.owner])).toEqual([
      ['u1', 'u1'],
      ['a1', 'a1'],
      ['session-part:a1:p2', 'a1'],
      ['u3', 'u3'],
      ['a3', 'a3'],
      ['u4', 'u4'],
      ['a4', 'a4'],
    ]);
    const prompts = promptsOf(MESSAGES);
    expect(readingOf(t, MESSAGES, prompts)).toBe('u1');

    // The top row now is the answer's part: its turn is u1's.
    scroll.scrollTo(9);
    await setup.renderOnce();
    expect(readingOf(read(), MESSAGES, prompts)).toBe('u1');

    scroll.scrollTo(17);
    await setup.renderOnce();
    expect(readingOf(read(), MESSAGES, prompts)).toBe('u3');
  });

  test('a row without an id belongs to the message of the row with one before it', async () => {
    // a1's tool calls grouped in a row of their own, which the host gives no id.
    const { scroll, setup, read } = await transcript(['u1', 'a1', '', 'u3', 'a3', 'u4', 'a4']);
    // The group's row is at the top, prompt u3's below it in view.
    scroll.scrollTo(9);
    await setup.renderOnce();
    expect(readingOf(read(), MESSAGES, promptsOf(MESSAGES))).toBe('u1');
  });

  test('rows above the first one with an id belong to the turn before it', async () => {
    // The host mounted only the tail of a1's turn: a footer without an id, then u3's rows.
    const { read } = await transcript(['', 'u3', 'a3', 'u4', 'a4']);
    expect(readingOf(read(), MESSAGES, promptsOf(MESSAGES))).toBe('u1');
    // A tail of an answer's turn without its first row: the answer's prompt.
    const answer = await transcript(['', 'a3', 'u4', 'a4']);
    expect(readingOf(answer.read(), MESSAGES, promptsOf(MESSAGES))).toBe('u3');
  });

  test('no transcript without a scroll box around message rows', async () => {
    const setup = await createTestRenderer({ width: 30, height: 8 });
    mounted.push(setup);
    const row = new BoxRenderable(setup.renderer, { id: 'u1' });
    setup.renderer.root.add(row);
    expect(transcriptOf(setup.renderer.root as unknown as Node, MESSAGES)).toBeUndefined();
  });
});

describe('isAtTop, scrollToTop and directionOf', () => {
  test('bring a mounted prompt to the top of the view', async () => {
    const { setup, read } = await transcript();
    expect(isAtTop(read(), 'u4')).toBe(false);
    expect(scrollToTop(read(), 'u4')).toBe(true);
    await setup.renderOnce();
    expect(isAtTop(read(), 'u4')).toBe(true);
    expect(readingOf(read(), MESSAGES, promptsOf(MESSAGES))).toBe('u4');
    expect(scrollToTop(read(), 'gone')).toBe(false);
  });

  test('tell which way a prompt is from the one being read', async () => {
    const { scroll, setup, read } = await transcript();
    const prompts = promptsOf(MESSAGES);
    expect(directionOf(read(), MESSAGES, prompts, 'u4')).toBe('down');
    // The prompt being read: its row is at the top or above it.
    expect(directionOf(read(), MESSAGES, prompts, 'u1')).toBe('up');
    scroll.scrollTo(20);
    await setup.renderOnce();
    expect(directionOf(read(), MESSAGES, prompts, 'u1')).toBe('up');
    expect(directionOf(read(), MESSAGES, prompts, 'gone')).toBeUndefined();
  });
});
