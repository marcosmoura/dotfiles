import { describe, expect, test } from 'bun:test';

import { formatSpeed, latestSpeed, streamingSpeed, turnSpeed } from '../src/speed.js';

const user = (id: string) => ({ id, type: 'user', time: { created: 0 } });
const idle = (id: string) => ({ id, type: 'idle', time: { created: 0 } });
const step = (
  id: string,
  time: { created: number; firstToken?: number; streamed?: number },
  output = 0,
  reasoning = 0,
  content: Array<{ type: string; text: string }> = [],
) => ({ id, type: 'assistant', time, tokens: { output, reasoning }, content });

describe('turnSpeed', () => {
  test("weighs every step of the turn by its streaming time, as OpenCode's footer", () => {
    const messages = [
      user('m1'),
      step('m2', { created: 0, firstToken: 1000, streamed: 1500 }, 40, 10),
      step('m3', { created: 2000, firstToken: 2500, streamed: 3000 }, 50),
    ];
    expect(turnSpeed(messages, 2, true)).toBe(100);
    // Up to the first step only.
    expect(turnSpeed(messages, 1, true)).toBe(100);
  });

  test('steps without a first token count from their request', () => {
    const messages = [user('m1'), step('m2', { created: 0, streamed: 2000 }, 100)];
    expect(turnSpeed(messages, 1, true)).toBe(50);
  });

  test('nothing until every step has streamed, or without tokens', () => {
    const messages = [
      user('m1'),
      step('m2', { created: 0, firstToken: 0, streamed: 1000 }, 10),
      step('m3', { created: 1000, firstToken: 1500 }),
    ];
    expect(turnSpeed(messages, 2, true)).toBeUndefined();
    expect(turnSpeed([user('m1'), step('m2', { created: 0, streamed: 1000 })], 1, true)).toBe(
      undefined,
    );
  });

  test('a turn starts at the first prompt after the last idle marker', () => {
    const messages = [
      user('m1'),
      step('m2', { created: 0, streamed: 1000 }, 1000),
      idle('m3'),
      user('m4'),
      // A prompt steering the running turn: still the same turn.
      step('m5', { created: 0, streamed: 1000 }, 10),
      user('m6'),
      step('m7', { created: 0, streamed: 1000 }, 30),
    ];
    expect(turnSpeed(messages, 6, false)).toBe(20);
  });
});

describe('streamingSpeed', () => {
  test('about 4 characters a token since the first token', () => {
    const message = step('m2', { created: 0, firstToken: 1000 }, 0, 0, [
      { type: 'reasoning', text: 'x'.repeat(200) },
      { type: 'text', text: 'y'.repeat(200) },
      { type: 'tool', text: 'ignored' },
    ]);
    expect(streamingSpeed(message, 3000)).toBe(50);
  });

  test('nothing before the first token, or once streamed', () => {
    const text = [{ type: 'text', text: 'abcd' }];
    expect(streamingSpeed(step('m', { created: 0 }, 0, 0, text), 1000)).toBeUndefined();
    expect(
      streamingSpeed(step('m', { created: 0, firstToken: 0, streamed: 10 }, 1, 0, text), 1000),
    ).toBeUndefined();
  });
});

describe('latestSpeed', () => {
  test('the streaming answer first, else the latest one with a speed', () => {
    const done = step('m2', { created: 0, firstToken: 0, streamed: 1000 }, 30);
    const streaming = step('m4', { created: 5000, firstToken: 6000 }, 0, 0, [
      { type: 'text', text: 'z'.repeat(80) },
    ]);
    expect(latestSpeed([done, user('m1')], 0)).toBe(30);
    expect(latestSpeed([user('m1'), done, user('m3'), streaming], 7000)).toBe(20);
    // Before its first token: the answer before it.
    const waiting = step('m4', { created: 5000 });
    expect(latestSpeed([user('m1'), done, user('m3'), waiting], 7000)).toBe(30);
    expect(latestSpeed([user('m1')], 0)).toBeUndefined();
  });

  test('formatSpeed writes it as the footer does', () => {
    expect(formatSpeed(144.25)).toBe('144.3 tok/s');
  });
});
