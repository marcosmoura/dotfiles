import { describe, expect, test } from 'bun:test';

import {
  axisEnd,
  cells,
  contextOf,
  endOf,
  fmtClock,
  fmtTokens,
  arrange,
  lanes,
  prettyModel,
  shorten,
  statusOf,
  treeOrder,
  type Status,
} from '../src/timeline.js';

const session = (extra: object = {}) => ({ time: { created: 0, updated: 50 }, ...extra });

describe('statusOf', () => {
  test('a running session runs', () =>
    expect(statusOf(session({ outcome: 'succeeded' }), true)).toBe('running'));
  test('success and idle are done', () => {
    expect(statusOf(session({ outcome: 'succeeded' }), false)).toBe('done');
    expect(statusOf({ time: { created: 0, updated: 5, idle: 5 } }, false)).toBe('done');
  });
  test('failed is an error, interrupted is stopped', () => {
    expect(statusOf(session({ outcome: 'failed' }), false)).toBe('failed');
    expect(statusOf(session({ outcome: 'interrupted' }), false)).toBe('stopped');
  });
  test('busy after the last idle runs, even with an old outcome', () => {
    expect(
      statusOf({ outcome: 'succeeded', time: { created: 0, updated: 9, busy: 8, idle: 5 } }, false),
    ).toBe('running');
    expect(
      statusOf({ outcome: 'succeeded', time: { created: 0, updated: 9, busy: 3, idle: 5 } }, false),
    ).toBe('done');
  });
  test('a session not yet started counts as running', () =>
    expect(statusOf(session(), false)).toBe('running'));
});

test('endOf prefers the idle time', () => {
  expect(endOf({ time: { created: 0, updated: 9, idle: 7 } }, 'done')).toBe(7);
  expect(endOf(session(), 'failed')).toBe(50);
  expect(endOf(session(), 'running')).toBeNull();
});

test('arrange lists running groups by start time, then the rest newest first', () => {
  const row = (id: string, depth: number, status: Status, start: number) => ({
    id,
    depth,
    status,
    start,
  });
  const { running, rest } = arrange([
    row('a', 0, 'done', 0),
    row('a1', 1, 'running', 5),
    row('b', 0, 'failed', 10),
    row('c', 0, 'running', 2),
    row('c1', 1, 'done', 3),
    row('d', 0, 'stopped', 30),
  ]);
  const ids = (groups: { id: string }[][]) => groups.map((group) => group.map((r) => r.id));
  // a counts as running through a1, and started before c.
  expect(ids(running)).toEqual([
    ['a', 'a1'],
    ['c', 'c1'],
  ]);
  expect(ids(rest)).toEqual([['d'], ['b']]);
  expect(arrange([])).toEqual({ running: [], rest: [] });
});

test('axisEnd', () => {
  expect(axisEnd([])).toBe(0);
  expect(
    axisEnd([
      { start: 0, end: 40 },
      { start: 10, end: 30 },
    ]),
  ).toBe(40);
  expect(
    axisEnd([
      { start: 0, end: 20 },
      { start: 50, end: null },
    ]),
  ).toBe(50);
});

describe('treeOrder', () => {
  const s = (id: string, created: number, parentID?: string) => ({
    id,
    parentID,
    time: { created },
  });
  test('children follow their parent, in spawn order', () => {
    const out = treeOrder(
      [s('b', 2, 'root'), s('a1', 3, 'a'), s('a', 1, 'root'), s('a2', 4, 'a')],
      'root',
    );
    expect(out.map((n) => `${n.session.id}:${n.depth}`)).toEqual(['a:0', 'a1:1', 'a2:1', 'b:0']);
  });
  test("an orphan counts as the root's", () =>
    expect(treeOrder([s('x', 1, 'gone')], 'root').map((n) => n.depth)).toEqual([0]));
  test('a cycle does not loop', () =>
    expect(treeOrder([s('a', 1, 'b'), s('b', 2, 'a')], 'root')).toEqual([]));
});

test('fmtClock', () => {
  expect(fmtClock(22_400)).toBe('0:22');
  expect(fmtClock(725_000)).toBe('12:05');
  expect(fmtClock(3_723_000)).toBe('1:02:03');
});

test('fmtTokens', () => {
  expect(fmtTokens(950)).toBe('950');
  expect(fmtTokens(46_200)).toBe('46K');
  expect(fmtTokens(1_000_000)).toBe('1.0M');
  expect(fmtTokens(999)).toBe('999');
  expect(fmtTokens(999_499)).toBe('999K');
  expect(fmtTokens(999_500)).toBe('1.0M');
});

test('cells counts wide characters twice', () => {
  expect(cells('abc')).toBe(3);
  expect(cells('a🚀')).toBe(3);
});

test('shorten', () => {
  expect(shorten('abc', 5)).toBe('abc');
  expect(shorten('abcdef', 4)).toBe('abc…');
  expect(shorten('abcdef', 1)).toBe('…');
  expect(shorten('abc', 0)).toBe('');
  expect(shorten('ab🚀cd', 4)).toBe('ab…');
  expect(shorten('ab🚀cd', 5)).toBe('ab🚀…');
});

test('prettyModel', () => {
  expect(prettyModel('claude-haiku-5-5')).toBe('Haiku 5.5');
  expect(prettyModel('claude-haiku-5-5', 'Claude Haiku 5.5')).toBe('Haiku 5.5');
  expect(prettyModel('gpt-x', 'GPT X')).toBe('GPT X');
});

test('contextOf reads the last assistant message with tokens', () => {
  const t = (input: number) => ({ input, output: 1, reasoning: 2, cache: { read: 10, write: 3 } });
  expect(contextOf([])).toBeNull();
  expect(
    contextOf([
      { type: 'assistant', tokens: t(5) },
      { type: 'assistant', tokens: t(100) },
      { type: 'user' },
    ]),
  ).toBe(116);
});

describe('lanes', () => {
  test('spans fill one axis', () => {
    const out = lanes(
      [
        { start: 0, end: 50 },
        { start: 50, end: null },
      ],
      100,
      10,
    );
    expect(out).toEqual([
      { before: 0, bar: 5, after: 5 },
      { before: 5, bar: 5, after: 0 },
    ]);
  });
  test('every lane is as wide as the axis', () => {
    for (const l of lanes(
      [
        { start: 0, end: 1 },
        { start: 3, end: 7 },
        { start: 9, end: 9 },
      ],
      9,
      13,
    )) {
      expect(l.before + l.bar + l.after).toBe(13);
    }
  });
  test('an empty list has no lanes', () => expect(lanes([], 10, 10)).toEqual([]));
  test('one cell still draws a bar', () =>
    expect(
      lanes(
        [
          { start: 0, end: 5 },
          { start: 5, end: 10 },
        ],
        10,
        1,
      ),
    ).toEqual([
      { before: 0, bar: 1, after: 0 },
      { before: 0, bar: 1, after: 0 },
    ]));
  test('an end past now stretches the axis', () => {
    const out = lanes([{ start: 0, end: 20 }], 10, 10);
    expect(out).toEqual([{ before: 0, bar: 10, after: 0 }]);
  });
  test('no room draws nothing', () =>
    expect(lanes([{ start: 0, end: 1 }], 1, 0)).toEqual([{ before: 0, bar: 0, after: 0 }]));
});
