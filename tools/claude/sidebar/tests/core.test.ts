import type { AgentInfo, SessionContextBreakdown } from 'claude-code';
import { expect, test } from 'claude-code/testing';

import {
  BRANCH_ICON,
  ZERO,
  add,
  breakdownOf,
  changesOf,
  clean,
  fableOf,
  filled,
  fmtClock,
  fmtLeft,
  fmtRate,
  fmtTokens,
  fmtUsd,
  fromBase64,
  keptFable,
  lanes,
  lastResponseOf,
  level,
  merge,
  newAgent,
  prettyModel,
  railOf,
  rowKey,
  sandboxOf,
  serverName,
  serversOf,
  shorten,
  thumbOf,
  tileOf,
  tilde,
  toBase64,
  usageOf,
  whereOf,
  windowOf,
} from '../hooks/core';
import type { Agent } from '../types';

// ---------------------------------------------------------------- tokens and figures

test('tokens add up field by field, starting from nothing', () => {
  expect(ZERO).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const a = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
  expect(add(ZERO, a)).toEqual(a);
  expect(add(a, a)).toEqual({ input: 2, output: 4, cacheRead: 6, cacheWrite: 8 });
  // Neither side is changed.
  expect(a).toEqual({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 });
});

test('the figures round where the next unit takes over', () => {
  expect([999, 1000, 999_499, 999_500].map(fmtTokens)).toEqual(['999', '1K', '999K', '1.0M']);
  expect([0, 999.94, 999.95].map(fmtRate)).toEqual(['0.0', '999.9', '1.0k']);
  expect([0, 999, 60_000, 3_600_000].map(fmtClock)).toEqual(['0:00', '0:00', '1:00', '1:00:00']);
  // A time already gone reads as no time, never a negative one.
  expect(fmtClock(-5000)).toBe('0:00');
  expect([-60_000, 59_999, 60_000, 24 * 3_600_000].map(fmtLeft)).toEqual([
    '<1m',
    '<1m',
    '1m',
    '1d 0h',
  ]);
  expect([0, 12.18, 0.005, 1234.5].map(fmtUsd)).toEqual(['$0.00', '$12.18', '$0.01', '$1234.50']);
});

test('a model id reads without its date and its window tag, and a bare name is capitalised', () => {
  expect(prettyModel('claude-sonnet-4-5-20250929[1m]')).toBe('Sonnet 4.5 1M');
  expect(prettyModel('claude-haiku-4')).toBe('Haiku 4');
  expect(prettyModel('Opus 4.1')).toBe('Opus 4.1');
  expect(prettyModel('opus')).toBe('Opus');
});

test('a line is cleaned of its runs of whitespace and cut by characters, not code units', () => {
  expect(clean('  one\n\ttwo   three \r\n')).toBe('one two three');
  expect(clean('')).toBe('');
  expect(shorten('short', 5)).toBe('short');
  expect(shorten('shorter', 5)).toBe('shor…');
  expect(shorten('anything', 1)).toBe('…');
  // An emoji is one cell to cut, though it is two UTF-16 units.
  expect(shorten('😀😀😀', 2)).toBe('😀…');
  expect(shorten('😀😀', 2)).toBe('😀😀');
});

test('a rate limit turns yellow at 75% and red at 90%', () => {
  expect([0, 74.9, 75, 89.9, 90, 100].map(level)).toEqual([
    'text',
    'text',
    'warning',
    'warning',
    'error',
    'error',
  ]);
});

test('a bar fills its share of the width, at least a cell once anything is used, never past it', () => {
  expect(filled(0, 60)).toBe(0);
  expect(filled(-3, 60)).toBe(0);
  expect(filled(0.1, 60)).toBe(1);
  expect(filled(41, 60)).toBe(25);
  expect(filled(100, 60)).toBe(60);
  expect(filled(130, 60)).toBe(60);
});

test('a lane keeps a cell on the axis however late its agent started', () => {
  const late: Agent = {
    ...newAgent({ id: 'x', title: 'x', type: 'Explore', model: '', now: 2000 }),
    endedAt: null,
  };
  // Spawned after the moment the timeline is drawn for: still one cell, at the end.
  expect(lanes([late], 1000, 10)).toEqual([{ before: 9, bar: 1, after: 0 }]);
});

// ---------------------------------------------------------------- readings

test("the engine's usage is kept with what it leaves out as nothing, and a bad reset time dropped", () => {
  const at = '2026-11-14T09:00:00Z';
  expect(
    usageOf({
      context: { tokens: 82_000, window: 200_000, percent: 41 },
      rateLimits: [
        { kind: 'seven_day', percentUsed: 70, resetsAt: at },
        { kind: 'five_hour', percentUsed: 3, resetsAt: 'soon' },
        { kind: 'five_hour', percentUsed: 0 },
      ],
      cost: { usd: 1.5 },
    } as never),
  ).toEqual({
    tokens: 82_000,
    window: 200_000,
    percent: 41,
    costUsd: 1.5,
    limits: [
      { kind: 'seven_day', percent: 70, resetsAt: Date.parse(at) },
      { kind: 'five_hour', percent: 3, resetsAt: null },
      { kind: 'five_hour', percent: 0, resetsAt: null },
    ],
  });
  expect(usageOf({ context: { window: 200_000 }, rateLimits: [] } as never)).toEqual({
    tokens: null,
    window: 200_000,
    percent: null,
    costUsd: null,
    limits: [],
  });
});

test('the breakdown has no compaction point where the engine names none', () => {
  const window = {
    categories: [{ name: 'Messages', tokens: 5, color: 'x', isDeferred: false, kind: 'used' }],
    isAutoCompactEnabled: true,
  } as unknown as SessionContextBreakdown;
  expect(breakdownOf(window)).toEqual({
    categories: [{ name: 'Messages', tokens: 5 }],
    compactAt: null,
  });
});

test('a sandbox setting that is no object leaves the sandbox off and the defaults on', () => {
  for (const sandbox of [true, 'on', ['enabled'], null]) {
    expect(sandboxOf({ sandbox } as never)).toEqual({
      isEnabled: false,
      autoAllowBash: true,
      allowUnsandboxed: true,
    });
  }
  // Only `true` turns it on.
  expect(sandboxOf({ sandbox: { enabled: 'yes' } } as never).isEnabled).toBe(false);
});

test('a Fable limit with no figure, or a reply of the wrong shape, is none', () => {
  const scoped = (extra: object) =>
    JSON.stringify({
      limits: [{ kind: 'weekly_scoped', scope: { model: { display_name: 'Fable' } }, ...extra }],
    });
  expect(fableOf(scoped({ percent: 12.5 }))).toBe(12.5);
  expect(fableOf(scoped({ percent: '12' }))).toBe(null);
  expect(fableOf(scoped({}))).toBe(null);
  expect(fableOf(JSON.stringify({ limits: 'none' }))).toBe(null);
  expect(fableOf(JSON.stringify([1, 2]))).toBe(null);
  expect(fableOf(JSON.stringify({ limits: [null, 3, { kind: 'weekly_scoped' }] }))).toBe(null);
  expect(keptFable({ percent: 1, at: '5' })).toBe(null);
  expect(keptFable([5])).toBe(null);
});

test('a diff that only deletes, or only adds, counts its own side', () => {
  expect(changesOf(' 1 file changed, 4 deletions(-)')).toEqual({ added: 0, removed: 4 });
  expect(changesOf(' 2 files changed, 1 insertion(+)')).toEqual({ added: 1, removed: 0 });
  expect(changesOf('')).toEqual({ added: 0, removed: 0 });
});

test('a reading of git with too few lines is no repository, and the root names the project', () => {
  expect(whereOf('/w/dotfiles', '/w/dotfiles/home')).toEqual({
    project: 'home',
    worktree: '',
    branch: '',
  });
  expect(whereOf('', '/w/scratch/')).toEqual({ project: 'scratch', worktree: '', branch: '' });
  // A repository with no branch line reads as on none.
  expect(whereOf('/w/dotfiles\n/w/dotfiles/.git', '/w/dotfiles').branch).toBe('');
});

test('the Powerline branch glyph is the one a Nerd Font draws', () => {
  expect(BRANCH_ICON).toBe('\uE0A0');
});

// ---------------------------------------------------------------- prompts

test("a row is told by its id's first 23 characters", () => {
  expect(rowKey('556d401b-8e17-467d-9d3a-8e8244448a86')).toBe('556d401b-8e17-467d-9d3a');
  expect(rowKey('556d401b-8e17-467d-9d3a-000000000000')).toBe(
    rowKey('556d401b-8e17-467d-9d3a-8e8244448a86'),
  );
  expect(rowKey('short')).toBe('short');
});

test('the rail keeps the latest 200 prompts, and a row drawn again with new text takes it', () => {
  const many = Array.from({ length: 205 }, (_, i) => [`p${i}`, `prompt ${i}`] as const);
  const long = railOf({ prompts: [], reading: null }, many, [], undefined);
  expect(long.prompts).toHaveLength(200);
  expect(long.prompts[0]?.id).toBe('p5');
  expect(long.reading).toBe('p204');

  const known = { prompts: [{ id: 'p1', text: 'old' }], reading: 'p1' };
  expect(railOf(known, [['p1', 'edited']], [], undefined).prompts).toEqual([
    { id: 'p1', text: 'edited' },
  ]);
  // A prompt that left but is no longer on the rail tells nothing: what was read stays.
  expect(railOf(known, [], [], { id: 'gone', isBelow: false }).reading).toBe('p1');
  // An empty rail reads nothing.
  expect(railOf({ prompts: [], reading: 'x' }, [], [], undefined)).toEqual({
    prompts: [],
    reading: null,
  });
});

test('a window larger than the list is the whole list', () => {
  expect(windowOf(3, 1, 1)).toEqual([1, 2]);
  expect(windowOf(3, 5, 8)).toEqual([0, 3]);
});

// ---------------------------------------------------------------- subagents

test('a new card is titled by its description on one line, or by its type without one', () => {
  expect(
    newAgent({ id: 'a', title: '  Look\n around ', type: 'Explore', model: 'm', now: 7 }),
  ).toEqual({
    id: 'a',
    title: 'Look around',
    type: 'Explore',
    model: 'm',
    effort: '',
    context: null,
    status: 'running',
    spawnedAt: 7,
    endedAt: null,
  });
  expect(newAgent({ id: 'a', title: ' \n ', type: 'Explore', model: '', now: 0 }).title).toBe(
    'Explore',
  );
});

test("a response's usage that is not a finite number counts as none", () => {
  const row = (usage: unknown, extra: object = {}) =>
    JSON.stringify({ type: 'assistant', message: { usage }, ...extra });
  expect(lastResponseOf(row({ input_tokens: '5', cache_read_input_tokens: 10 }))).toEqual({
    effort: '',
    context: 10,
  });
  expect(lastResponseOf(row({ input_tokens: null }))).toBe(null);
  expect(lastResponseOf(row(undefined))).toBe(null);
  expect(lastResponseOf(row({ input_tokens: 3 }, { effort: 4 }))).toEqual({
    effort: '',
    context: 3,
  });
  expect(lastResponseOf('[1]')).toBe(null);
});

test('the engine list opens cards for waiting agents, fails failed ones, and leaves ended cards be', () => {
  const info = (id: string, status: AgentInfo['status'], name?: string): AgentInfo => ({
    id,
    description: `task ${id}`,
    type: 'general-purpose',
    status,
    ...(name === undefined ? {} : { name }),
  });
  const done: Agent = {
    ...newAgent({ id: 'd', title: 'd', type: 'x', model: '', now: 1 }),
    status: 'done',
    endedAt: 2,
  };
  const running = newAgent({ id: 'r', title: 'r', type: 'x', model: '', now: 1 });
  const cards = [done, running];
  // An ended card is not ended again, nor revived by a live listing.
  expect(merge(cards, [info('d', 'killed')], 9)).toBe(cards);
  expect(merge(cards, [info('d', 'running')], 9)).toBe(cards);
  const next = merge(
    cards,
    [info('r', 'failed'), info('p', 'pending'), info('w', 'waiting', 'Reviewer')],
    9,
  );
  expect(next.map((a) => [a.id, a.status, a.endedAt, a.type])).toEqual([
    ['d', 'done', 2, 'x'],
    ['r', 'failed', 9, 'x'],
    ['p', 'running', null, 'general-purpose'],
    ['w', 'running', null, 'Reviewer'],
  ]);
  expect(merge([], [], 0)).toEqual([]);
});

// ---------------------------------------------------------------- pictures

test('base64 is standard and padded, and reading it skips what is no base64', () => {
  const bytes = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
  expect(['', 'f', 'fo', 'foo', 'foob', 'fooba', 'foobar'].map((s) => toBase64(bytes(s)))).toEqual([
    '',
    'Zg==',
    'Zm8=',
    'Zm9v',
    'Zm9vYg==',
    'Zm9vYmE=',
    'Zm9vYmFy',
  ]);
  expect([...fromBase64('Zm9v\nYmE=')]).toEqual([...bytes('fooba')]);
  expect([...fromBase64('')]).toEqual([]);
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  expect([...fromBase64(toBase64(all))]).toEqual([...all]);
});

/** A BMP header for `width` by `height` pixels (a negative height stored top-down) at `bits` a pixel. */
const bmpOf = (width: number, height: number, bits: number, pixels: number[]) => {
  const header = new Uint8Array(54);
  const view = new DataView(header.buffer);
  header.set([0x42, 0x4d]);
  view.setUint32(10, 54, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(28, bits, true);
  return Uint8Array.of(...header, ...pixels);
};

test('a 32-bit BMP stored top-down reads as it is stored, and anything else is no thumbnail', () => {
  // One pixel wide, two tall, top-down: red over blue, each blue, green, red, alpha.
  const thumb = thumbOf(bmpOf(1, -2, 32, [0, 0, 255, 255, 255, 0, 0, 255]));
  expect(thumb).toMatchObject({ columns: 1, rows: 1 });
  expect([...new Uint32Array(fromBase64(thumb?.cells ?? '').buffer)]).toEqual([
    0x2580, 0xff0000, 0x0000ff,
  ]);
  // Not a BMP, a depth it does not read, no pixels, or fewer bytes than it says.
  const notBmp = bmpOf(1, 1, 24, [1, 2, 3, 0]);
  notBmp[1] = 0;
  expect(thumbOf(notBmp)).toBeNull();
  expect(thumbOf(bmpOf(1, 1, 24, [1, 2, 3, 0]))).not.toBeNull();
  expect(thumbOf(bmpOf(1, 1, 8, [1, 0, 0, 0]))).toBeNull();
  expect(thumbOf(bmpOf(0, 1, 24, [0, 0, 0, 0]))).toBeNull();
  expect(thumbOf(bmpOf(2, 2, 24, [0, 0, 0]))).toBeNull();
});

test('a tile is never less than a cell either way', () => {
  expect(tileOf(1, 10_000, 8, 80)).toEqual({ columns: 1, rows: 8 });
  expect(tileOf(10_000, 1, 8, 80)).toEqual({ columns: 80, rows: 1 });
});

// ---------------------------------------------------------------- paths and MCP

test('only the home folder itself, or a path under it, is told with a tilde', () => {
  expect(tilde('/Users/me', '/Users/me')).toBe('~');
  expect(tilde('/Users/meg/x', '/Users/me')).toBe('/Users/meg/x');
  expect(tilde('/Users/me/x', '')).toBe('/Users/me/x');
});

test("a plugin's MCP server goes by its own name, any other by its id", () => {
  expect(serverName('plugin_playwright_playwright')).toBe('playwright');
  expect(serverName('plugin_figcraft_figma_dev')).toBe('figma_dev');
  expect(serverName('context7')).toBe('context7');
  expect(serverName('plugin_')).toBe('plugin_');
  // One server under its id and its plugin name is one entry; tools of no server are not counted.
  expect(serversOf(['mcp__plugin_x_grep__a', 'mcp__grep__b', 'mcp__bad', 'Bash'])).toEqual([
    { name: 'grep', tools: 2 },
  ]);
  expect(serversOf([])).toEqual([]);
});
