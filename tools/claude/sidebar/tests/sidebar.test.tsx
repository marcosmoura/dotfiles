import type { AgentInfo, On, SessionContextBreakdown } from 'claude-code';
import { expect, mock, test } from 'claude-code/testing';
import type { Engine, Mounted } from 'claude-code/testing';

import {
  agentType,
  alarm,
  breakdownOf,
  changesOf,
  fableOf,
  fmtClock,
  fmtLeft,
  fmtPercent,
  fmtRate,
  fromBase64,
  imagesIn,
  fmtTokens,
  hitRate,
  keptFable,
  lanes,
  lastResponseOf,
  merge,
  modeIn,
  modeLabel,
  newAgent,
  thumbOf,
  tileOf,
  tilde,
  toBase64,
  prettyModel,
  railOf,
  sandboxOf,
  segments,
  serversOf,
  shorten,
  tally,
  tokenRate,
  whereOf,
  windowOf,
} from '../hooks/core';
import type { Agent, Status } from '../types';

// ---------------------------------------------------------------- pure behaviour

test('figures read as the pane draws them', () => {
  expect(prettyModel('claude-fable-5-2')).toBe('Fable 5.2');
  expect(prettyModel('claude-opus-4-1-20250805')).toBe('Opus 4.1');
  expect(prettyModel('claude-sonnet-5-5[1m]')).toBe('Sonnet 5.5 1M');
  expect(prettyModel('')).toBe('');
  expect([9, 950, 23_000, 82_400, 200_000, 1_000_000, 1_234_000].map(fmtTokens)).toEqual([
    '9',
    '950',
    '23K',
    '82K',
    '200K',
    '1.0M',
    '1.2M',
  ]);
  expect([18_000, 466_000, 3_729_000].map(fmtClock)).toEqual(['0:18', '7:46', '1:02:09']);
  expect([20_000, 25 * 60_000, 130 * 60_000, 37 * 3_600_000].map(fmtLeft)).toEqual([
    '<1m',
    '25m',
    '2h 10m',
    '1d 13h',
  ]);
  expect([70, 23.5].map(fmtPercent)).toEqual(['70%', '23.5%']);
  expect([103.94, 1234].map(fmtRate)).toEqual(['103.9', '1.2k']);
  expect(shorten('Inventory AX rows', 13)).toBe('Inventory AX…');
});

test('the cache hit rate and the token rate come from the requests the sidebar saw', () => {
  const spent = { input: 100, output: 900, cacheRead: 800, cacheWrite: 100 };
  expect(hitRate(spent)).toBe(80);
  expect(hitRate({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })).toBe(null);
  // Uncached input and output, over the requests' own time.
  expect(tokenRate(spent, 10_000)).toBe(100);
  expect(tokenRate(spent, 0)).toBe(null);
});

test('the context fill turns orange past 65% and red past 85%', () => {
  expect([0, 65, 66, 85, 86, 100].map(alarm)).toEqual([
    null,
    null,
    'claude',
    'claude',
    'error',
    'error',
  ]);
});

test("a permission mode is read off Claude Code's own hint line, and told in words", () => {
  expect(modeIn('⏸ plan mode on (shift+tab to cycle)')).toBe('plan');
  expect(modeIn('⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt')).toBe('acceptEdits');
  expect(modeIn('⏵⏵ auto mode on (shift+tab to cycle)')).toBe('auto');
  expect(modeIn('⏵⏵ bypass permissions on (shift+tab to cycle)')).toBe('bypassPermissions');
  expect(modeIn('? for shortcuts')).toBe(undefined);
  expect(['auto', 'acceptEdits', 'bypassPermissions', ''].map(modeLabel)).toEqual([
    'auto',
    'accept edits',
    'bypass permissions',
    '',
  ]);
});

test('a bar is shared out by size and always adds up to its width', () => {
  // A part too small for a cell of its own still shows: it takes one from the widest.
  expect(segments([38, 0.1, 8, 35, 19], 50)).toEqual([18, 1, 4, 17, 10]);
  expect(segments([1, 1, 1], 10)).toEqual([4, 3, 3]);
  // With fewer cells than parts the width holds, and the smallest parts go without.
  expect(segments([5, 4, 3, 2, 1], 2)).toEqual([1, 1, 0, 0, 0]);
  expect(segments([3, 1], 0)).toEqual([0, 0]);
  expect(segments([0, 0], 10)).toEqual([0, 0]);
  expect(segments([], 10)).toEqual([]);
});

const agent = (
  id: string,
  spawnedAt: number,
  endedAt: number | null,
  status: Status = endedAt === null ? 'running' : 'done',
): Agent => ({
  ...newAgent({ id, title: id, type: 'Explore', model: '', now: spawnedAt }),
  status,
  endedAt,
});

test('lanes share one time axis from the first spawn to now', () => {
  expect(lanes([agent('one', 0, 250), agent('two', 500, null)], 1000, 20)).toEqual([
    { before: 0, bar: 5, after: 15 },
    { before: 10, bar: 10, after: 0 },
  ]);
  // A run too short to see still takes a cell, and one that starts now stays on the axis.
  expect(lanes([agent('one', 0, 1), agent('two', 1000, null)], 1000, 10)).toEqual([
    { before: 0, bar: 1, after: 9 },
    { before: 9, bar: 1, after: 0 },
  ]);
  expect(lanes([], 1000, 10)).toEqual([]);
});

test('the subagents are counted by kind, and an agent type is told by its own name', () => {
  const list = [
    agent('a', 1, 5),
    agent('b', 2, null),
    agent('c', 3, 6, 'failed'),
    agent('d', 4, 7),
    agent('e', 5, 8, 'stopped'),
    agent('f', 6, null),
  ];
  expect(tally(list)).toEqual({ run: 2, done: 2, err: 2 });
  expect(['Explore', 'general-purpose', 'feature-dev:code-reviewer'].map(agentType)).toEqual([
    'explore',
    'general-purpose',
    'code-reviewer',
  ]);
});

test('the rail keeps the prompts in the order the transcript drew them, and tells the one being read', () => {
  const drawn = railOf(
    { prompts: [], reading: null },
    [
      ['p1', 'Explain a debounce'],
      ['p2', 'Write one in TypeScript'],
    ],
    [],
    undefined,
  );
  // Before the transcript has said what is on screen: the latest.
  expect(drawn).toEqual({
    prompts: [
      { id: 'p1', text: 'Explain a debounce' },
      { id: 'p2', text: 'Write one in TypeScript' },
    ],
    reading: 'p2',
  });
  // The topmost of those on screen, however the transcript listed them.
  expect(railOf(drawn, [['p3', 'Add a leading edge']], ['p3', 'p2'], undefined).reading).toBe('p2');
  // None on screen: the one that last left, or the one before it when it went off the bottom.
  expect(railOf(drawn, [], [], { id: 'p2', isBelow: false }).reading).toBe('p2');
  expect(railOf(drawn, [], [], { id: 'p2', isBelow: true }).reading).toBe('p1');
  expect(railOf(drawn, [], [], { id: 'p1', isBelow: true }).reading).toBe('p1');
  // A row drawn again is no new prompt, and nothing said keeps what was being read.
  expect(
    railOf({ ...drawn, reading: 'p1' }, [['p1', 'Explain a debounce']], [], undefined),
  ).toEqual({ ...drawn, reading: 'p1' });
  // Rows are drawn as they scroll into view. The rail follows the conversation's own order, a prompt
  // it does not hold yet staying last; a row with no id yet is left out.
  const scrolled = railOf(
    { prompts: [], reading: null },
    [
      ['p3', 'third'],
      ['new', 'just typed'],
      ['placeholder', '/clear'],
      ['p1', 'first'],
      ['p2', 'second'],
    ],
    [],
    undefined,
    ['p1', 'x', 'p2', 'p3'],
  );
  expect(scrolled.prompts.map((p) => p.id)).toEqual(['p1', 'p2', 'p3', 'new']);
  // A prompt typed over a running turn is drawn under a queue's id, then under its own: one row.
  const queued = railOf(
    { prompts: [], reading: null },
    [
      ['q-a', 'and run the tests'],
      ['p1', 'first'],
      ['q-b', 'and run the tests'],
    ],
    [],
    undefined,
    ['p1'],
  );
  expect(queued.prompts.map((p) => p.id)).toEqual(['p1', 'q-b']);
  const taken = railOf(queued, [['p2', 'and run the tests']], [], undefined, ['p1', 'p2']);
  expect(taken.prompts.map((p) => p.id)).toEqual(['p1', 'p2']);
  // The transcript draws a typed prompt under its stored id with the last group zeroed: the same row.
  const zeroed = railOf(
    { prompts: [], reading: null },
    [
      ['76a28725-649b-482a-a19f-a3444aa54ad0', 'second'],
      ['556d401b-8e17-467d-9d3a-000000000000', 'first'],
    ],
    [],
    undefined,
    ['556d401b-8e17-467d-9d3a-8e8244448a86', '76a28725-649b-482a-a19f-a3444aa54ad0'],
  );
  expect(zeroed.prompts.map((p) => p.text)).toEqual(['first', 'second']);
});

test('the opened rail is a window of rows around the prompt being read', () => {
  expect(windowOf(20, 10, 8)).toEqual([6, 14]);
  expect(windowOf(20, 0, 8)).toEqual([0, 8]);
  expect(windowOf(20, 19, 8)).toEqual([12, 20]);
  expect(windowOf(5, 2, 8)).toEqual([0, 5]);
  expect(windowOf(0, 0, 8)).toEqual([0, 0]);
});

test('the sandbox is read off the merged settings', () => {
  expect(sandboxOf({ sandbox: { enabled: true } })).toEqual({
    isEnabled: true,
    autoAllowBash: true,
    allowUnsandboxed: true,
  });
  expect(
    sandboxOf({
      sandbox: { enabled: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false },
    }),
  ).toEqual({
    isEnabled: true,
    autoAllowBash: false,
    allowUnsandboxed: false,
  });
  expect(sandboxOf({}).isEnabled).toBe(false);
});

/** What Anthropic's usage endpoint answers: the account's limits, the weekly ones scoped to a model among them. */
const usageReply = (fable: number) =>
  JSON.stringify({
    five_hour: { utilization: 0 },
    seven_day: { utilization: 71 },
    limits: [
      { kind: 'weekly', percent: 71, resets_at: '2026-11-14T09:00:00Z' },
      {
        kind: 'weekly_scoped',
        scope: { model: { display_name: 'Claude Sonnet' } },
        percent: 3,
        resets_at: null,
      },
      {
        kind: 'weekly_scoped',
        scope: { model: { display_name: 'Claude Fable' } },
        percent: fable,
        resets_at: '2026-11-14T09:00:00Z',
      },
    ],
  });

test("the Fable limit is the weekly one scoped to the Fable models in the usage endpoint's reply", () => {
  expect(fableOf(usageReply(87))).toBe(87);
  expect(
    fableOf(
      JSON.stringify({
        limits: [
          {
            kind: 'weekly_scoped',
            scope: { model: { display_name: 'Claude Sonnet' } },
            percent: 3,
          },
        ],
      }),
    ),
  ).toBe(null);
  expect(fableOf('{}')).toBe(null);
  expect(fableOf('not json')).toBe(null);
  // What the store keeps of the last asking is taken only as the figure and the time it should be.
  expect(keptFable({ percent: 87, at: 5 })).toEqual({ percent: 87, at: 5 });
  expect(keptFable({ percent: null, at: 5 })).toEqual({ percent: null, at: 5 });
  expect([
    keptFable(undefined),
    keptFable({ percent: '87', at: 5 }),
    keptFable({ percent: 87 }),
  ]).toEqual([null, null, null]);
});

test('uncommitted lines add up over the unstaged and the staged diff', () => {
  expect(
    changesOf(
      ' 3 files changed, 92 insertions(+), 72 deletions(-)\n 1 file changed, 1 insertion(+)',
    ),
  ).toEqual({ added: 93, removed: 72 });
  expect(changesOf('\n')).toEqual({ added: 0, removed: 0 });
});

test("the row under the prompt names the project's folder from the person's home", () => {
  expect(tilde('/Users/me/Projects/dotfiles', '/Users/me')).toBe('~/Projects/dotfiles');
});

test('the header is told where the session works: the project, its branch, and the worktree when it is in a linked one', () => {
  expect(whereOf('/w/dotfiles\n/w/dotfiles/.git\npersonal', '/w/dotfiles')).toEqual({
    project: 'dotfiles',
    worktree: '',
    branch: 'personal',
  });
  // Started in a folder of the repository: still the repository's name.
  expect(whereOf('/w/dotfiles\n/w/dotfiles/.git\npersonal', '/w/dotfiles/home').project).toBe(
    'dotfiles',
  );
  expect(
    whereOf(
      '/w/dotfiles/.claude/worktrees/fix-bar\n/w/dotfiles/.git\nworktree-fix-bar',
      '/w/dotfiles/.claude/worktrees/fix-bar',
    ),
  ).toEqual({
    project: 'dotfiles',
    worktree: 'fix-bar',
    branch: 'worktree-fix-bar',
  });
  // A detached HEAD is on no branch, and a submodule's git directory is not a worktree's.
  expect(whereOf('/w/dotfiles\n/w/dotfiles/.git\nHEAD', '/w/dotfiles').branch).toBe('');
  expect(whereOf('/w/super/sub\n/w/super/.git/modules/sub\nmain', '/w/super/sub')).toEqual({
    project: 'sub',
    worktree: '',
    branch: 'main',
  });
  expect(whereOf(null, '/tmp/scratch')).toEqual({ project: 'scratch', worktree: '', branch: '' });
});

const category = (
  name: string,
  tokens: number,
  kind: 'used' | 'free' | 'buffer' | 'deferred' = 'used',
) => ({
  name,
  tokens,
  color: 'inactive',
  isDeferred: kind === 'deferred',
  kind,
});

/** A window of 200K, 82K of it used, auto-compaction at 184K. */
const WINDOW: SessionContextBreakdown = {
  categories: [
    category('System prompt', 9_000),
    category('System tools', 18_000),
    category('MCP tools', 0),
    category('MCP tools (deferred)', 30_000, 'deferred'),
    category('Memory files', 2_000),
    category('Messages', 53_000),
    category('Free space', 102_000, 'free'),
    category('Autocompact buffer', 16_000, 'buffer'),
  ],
  totalTokens: 82_000,
  maxTokens: 200_000,
  rawMaxTokens: 200_000,
  autocompactSource: 'auto',
  percentage: 41,
  gridRows: [],
  model: 'claude-fable-5-2',
  memoryFiles: [],
  mcpTools: [],
  agents: [],
  autoCompactThreshold: 184_000,
  isAutoCompactEnabled: true,
  apiUsage: null,
};

test('the breakdown keeps what fills the window', () => {
  expect(breakdownOf(WINDOW)).toEqual({
    categories: [
      { name: 'System prompt', tokens: 9_000 },
      { name: 'System tools', tokens: 18_000 },
      { name: 'Memory files', tokens: 2_000 },
      { name: 'Messages', tokens: 53_000 },
    ],
    compactAt: 184_000,
  });
  expect(breakdownOf({ ...WINDOW, isAutoCompactEnabled: false }).compactAt).toBe(null);
});

test("the cards follow the engine's own list of agents", () => {
  const info = (id: string, status: AgentInfo['status']) => ({
    id,
    description: `task ${id}`,
    type: 'Explore',
    status,
  });
  const cards = [agent('a1', 10, null)];
  // Nothing to change: the same array, so no state is written.
  expect(merge(cards, [info('a1', 'running')], 50)).toBe(cards);
  // An agent the engine says was killed is closed; a live one never seen spawning gets a card from now.
  const next = merge(
    cards,
    [info('a1', 'killed'), info('a2', 'running'), info('a3', 'completed')],
    50,
  );
  expect(next.map((a) => [a.id, a.status, a.spawnedAt, a.endedAt])).toEqual([
    ['a1', 'stopped', 10, 50],
    ['a2', 'running', 50, null],
  ]);
  expect(next[1]?.title).toBe('task a2');
});

/** A response as a subagent's transcript keeps it. */
const response = (effort: string | undefined, input: number, read: number, written: number) =>
  JSON.stringify({
    type: 'assistant',
    agentId: 'a1',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', name: 'Agent', input: { effort: 'low' } }],
      usage: {
        input_tokens: input,
        cache_creation_input_tokens: written,
        cache_read_input_tokens: read,
        output_tokens: 58,
      },
    },
    ...(effort === undefined ? {} : { effort }),
  });

test("a subagent's effort and context are those of the last response in its transcript", () => {
  // The context is what the response was answered over: what it wrote is not in it.
  expect(lastResponseOf(response('medium', 2, 4309, 2388))).toEqual({
    effort: 'medium',
    context: 6699,
  });
  // A model that takes no effort names none: the one a call inside the response asks for is not its own.
  expect(lastResponseOf(response(undefined, 2, 0, 14_041))).toEqual({
    effort: '',
    context: 14_043,
  });
  // No response, one that reports no input (an API error's stand-in), and no row at all.
  expect(lastResponseOf(JSON.stringify({ type: 'user', message: { content: 'hi' } }))).toBe(null);
  expect(lastResponseOf(response('medium', 0, 0, 0))).toBe(null);
  expect(lastResponseOf('')).toBe(null);
});

// ---------------------------------------------------------------- drawing

const NOW = 1_800_000_000_000;
/**
 * The bar's coloured parts for the window above, a colour a category: at 41% used they share 25 of
 * the bar's 60 cells, and the other 35 are what is left of the window.
 */
const STACKED = [
  ['merged', 3],
  ['ide', 5],
  ['success', 1],
  ['error', 16],
];

/**
 * The engine beneath the sidebar: a session ten minutes old on Fable in the `dotfiles` repository,
 * 41% of its window used, with uncommitted lines in its working tree.
 */
const engine = (on: On) => {
  const clock = mock.clock(on, { now: NOW });
  const world = {
    isRepo: true,
    revParse: '/work/dotfiles\n/work/dotfiles/.git\npersonal',
    unstaged: ' 3 files changed, 92 insertions(+), 72 deletions(-)',
    staged: ' 1 file changed, 1 insertion(+)',
    hasBreakdown: true,
    root: '/work/dotfiles',
    login: { handle: 'login-1', kind: 'bearer' } as { handle: string; kind: 'bearer' } | null,
    usage: { status: 200, ok: true, headers: {}, text: usageReply(87) },
    asked: [] as unknown[],
    viewed: [] as (string | undefined)[],
    /** The last response in each subagent's transcript, by the subagent's id. */
    responses: {} as Record<string, string>,
    /** What opening the pane answers, and why the main view would not move (none: it moves). */
    opened: { isPlaced: true } as { isPlaced: true } | { isPlaced: false; reason: string },
    viewDenied: undefined as string | undefined,
    toasts: [] as string[],
    /** What a shell script prints, by a pattern of its text; the files `$.fs.read` holds, as base64. */
    scripts: [] as [RegExp, string][],
    files: {} as Record<string, string>,
    settings: { sandbox: { enabled: true } } as Record<string, unknown>,
    /** Why the next spawns are refused, and the ids they get in place of the next number. */
    spawnDenied: undefined as string | undefined,
    agentIds: [] as string[],
  };
  let spawned = 0;
  mock.store(on);
  on('session.authorize', () => ({ value: world.login }));
  on('http.fetch', (_$, e) => (world.asked.push(e), { value: world.usage }));
  on('command.register', (_$, e) => ({ value: { command: e.name } }));
  on('ui.open', () => ({ value: world.opened }));
  on(
    'ui.view',
    (_$, e) => (
      world.viewed.push(e.agentId),
      { value: world.viewDenied === undefined ? {} : { deny: world.viewDenied } }
    ),
  );
  on('ui.toast', (_$, e) => (world.toasts.push(e.text), { value: undefined }));
  on('fs.read', (_$, e) => ({ value: { base64: world.files[e.path] ?? '' } }));
  on('session.start', (_$, e) => ({ cwd: e.cwd }));
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }));
  on('session.model', () => ({ value: 'claude-fable-5-2' }));
  on('session.root', () => ({ value: world.root }));
  on('session.version', () => ({ value: { version: '2.1.322' } }));
  on('session.turns', () => ({ value: 12 }));
  on('session.usage', (_$, e) => ({
    value: {
      startedAt: NOW - 600_000,
      context: {
        tokens: 82_000,
        window: 200_000,
        percent: 41,
        ...(e.breakdown !== undefined && world.hasBreakdown ? { breakdown: WINDOW } : {}),
      },
      rateLimits: [
        { kind: 'five_hour', percentUsed: 0 },
        {
          kind: 'seven_day',
          percentUsed: 70,
          resetsAt: new Date(NOW + 37 * 3_600_000).toISOString(),
        },
      ],
      cost: { usd: 12.18 },
    },
  }));
  on('settings.read', () => ({ value: world.settings }));
  on('process.run', (_$, e) => {
    const args = e.argv.slice(1).join(' ');
    const scripted = world.scripts.find(([pattern]) => pattern.test(e.argv.join(' ')));
    if (scripted !== undefined) {
      return {
        value: {
          exitCode: 0,
          stdout: scripted[1],
          stderr: '',
          isStdoutTruncated: false,
          isStderrTruncated: false,
        },
      };
    }
    const asked = /^-c grep .*\/subagents\/agent-(\w+)\.jsonl$/.exec(args)?.[1];
    if (asked !== undefined) {
      return {
        value: {
          exitCode: 0,
          stdout: world.responses[asked] ?? '',
          stderr: '',
          isStdoutTruncated: false,
          isStderrTruncated: false,
        },
      };
    }
    const stdout = args.startsWith('rev-parse')
      ? world.revParse
      : args === 'diff --shortstat'
        ? world.unstaged
        : world.staged;
    return {
      value: {
        exitCode: world.isRepo ? 0 : 128,
        stdout: world.isRepo ? stdout : '',
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });
  on('agent.list', () => ({ value: [] }));
  on('agent.spawn', () =>
    world.spawnDenied === undefined
      ? { model: 'claude-sonnet-5-5', agentId: world.agentIds.shift() ?? `a${++spawned}` }
      : { deny: world.spawnDenied },
  );
  on('turn.start', (_$, e) => ({ turnId: e.turnId }));
  on('turn.complete', () => ({ text: '' }));
  on('tool.call', () => ({ result: {} }));
  on('session.measure', (_$, e) => ({ changed: e.changed }));
  // The model beneath: two seconds a request, 100 fresh tokens in and 50 out, 800 read from the cache.
  on('turn.step', async function* (_$, e) {
    await clock.sleep(2000);
    const usage = {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 100,
      model: e.model,
    };
    yield { kind: 'stop' as const, stopReason: 'end_turn' as const, usage };
    return {
      turnId: e.turnId,
      index: e.index,
      answer: '',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage,
    };
  });
  return { clock, world };
};

/** One model request, run to its end on the mocked clock. */
const step = async (
  $: Engine,
  clock: ReturnType<typeof mock.clock>,
  request: { turnId: string; model: string; effort?: 'max'; agentId?: string },
) => {
  const stream = $.turn.step({ index: 0, messageCount: 1, ...request });
  const first = stream.next();
  await clock.advance(2000);
  await first;
  for await (const chunk of stream) {
    void chunk;
  }
  await stream.result;
};

const pane = (bodyColumns: number, agentId?: string, bodyRows = 60) => ({
  plugin: 'sidebar',
  component: 'Pane' as const,
  requestId: 'sidebar',
  props: {
    title: 'Sidebar',
    isFocused: true,
    bodyColumns,
    placement: 'dock' as const,
    scroll: { offset: 0, bodyRows },
    view: agentId === undefined ? {} : { agentId },
  },
});

let calls = 0;
const spawn = (description: string, subagentType = 'Explore') => ({
  prompt: description,
  description,
  subagentType,
  tool_use_id: `tu${++calls}`,
  provider: { plugin: 'engine', tier: 'core' as const },
  parentModel: 'claude-fable-5-2',
  background: true,
  fork: false,
});

const start = ($: Engine) =>
  $.session.start({ cwd: '/work/dotfiles', surface: 'terminal', isInteractive: true });

test('a fresh session draws the header, the context, the grid and the subagents on every surface and width', async ($, on) => {
  const { clock } = engine(on);
  await start($);
  // The Fable limit is asked for from a timer, off the start itself.
  await clock.settle();
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    for (const cols of [14, 26, 40, 66, 120]) {
      const ui = await $.ui.mount({ ...pane(cols), surface });
      const has = async (text: RegExp) =>
        expect(await ui.find({ type: 'Text', text })).toBeDefined();
      // Where the session works, read as a sentence: the project, then the branch it is on.
      await has(/^dotfiles on \uE0A0 personal$/);
      expect((await ui.find({ type: 'Text', text: /^dotfiles$/ }))?.props.bold).toBe(true);
      expect((await ui.find({ type: 'Text', text: /^\uE0A0 personal$/ }))?.props.color).toBe(
        'suggestion',
      );
      await has(/^Fable 5\.2$/);
      await has(/^ ▶ Context $/);
      await has(/^v2\.1\.322$/);
      await has(/^41% \/ 92%$/);
      await has(/^82K \/ 200K$/);
      await has(/^\$12\.18$/);
      await has(/^12$/);
      await has(/^\+93,-72$/);
      await has(/^70% · resets in 1d 13h$/);
      await has(/^87%$/);
      await has(/^on · bash auto-allowed · escape hatch on$/);
      for (const label of [
        'Duration',
        'Cost',
        'Cache',
        'Turns',
        'Changes',
        't/s',
        '7d limit',
        'Fable Limit',
        'Sandbox',
      ]) {
        expect((await ui.find({ type: 'Text', text: new RegExp(`^${label}$`) }))?.props.color).toBe(
          'inactive',
        );
      }
      // The subagents' section, open with none to draw: its header, one line of counts, a colour a
      // kind, and a line that says so.
      await has(/^ ▼ Subagents $/);
      await has(/^no subagents yet$/);
      for (const [count, color] of [
        ['● 0 run', 'warning'],
        ['✓ 0 done', 'success'],
        ['✕ 0 errors', 'error'],
      ] as const) {
        expect((await ui.find({ type: 'Text', text: new RegExp(`^${count}$`) }))?.props.color).toBe(
          color,
        );
      }
      // What the earlier layouts showed and this one leaves out.
      expect(
        await ui.find({
          type: 'Text',
          text: /requests|read-denied|5h limit|last req|running · /,
        }),
      ).toBeUndefined();
      // No prompt drawn yet: the rail says so.
      await has(/^ ▶ Prompts $/);
      await has(/^no prompts yet$/);
      expect((await ui.findAll({ type: 'Button' })).map((button) => button.key)).toEqual([
        'context',
        'prompts',
        'subagents',
      ]);
      await ui.unmount();
    }
  }
});

test('the sections share one header: the same chip, the same hover, the same space under it once opened', async ($, on) => {
  engine(on);
  await start($);
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...pane(66), surface });
    // What each header's button holds: its one chip, as the surface is handed it.
    const chips = async () =>
      Promise.all(['context', 'subagents'].map(async (key) => (await ui.find({ key }))?.children));
    const gaps = async () =>
      Promise.all(
        [/^41% \/ 92%82K \/ 200K$/, /^● 0 run · ✓ 0 done · ✕ 0 errors$/].map(
          async (text) => (await ui.find({ type: 'Box', text }))?.props.marginTop,
        ),
      );
    // At rest a chip in the accent's colour; under the pointer a gray one, its lettering still dark.
    // The hover names its colours the other way round and inverts them, as the surface inverts a label.
    const chip = (text: string) => [
      {
        type: 'Text',
        props: { bold: true, backgroundColor: 'bashBorder', color: 'inverseText' },
        hover: { color: 'inactive', backgroundColor: 'inverseText', inverse: true },
        children: [text],
      },
    ];
    // The context starts closed and the subagents open.
    expect(await chips()).toMatchObject([chip(' ▶ Context '), chip(' ▼ Subagents ')]);
    // The surface applies a hover while the pointer is over the nearest keyed Box: each chip sits
    // alone in one, so only the chip itself lights it.
    for (const key of ['context', 'subagents']) {
      expect((await ui.find({ type: 'Box', key: `${key}-chip` }))?.children).toMatchObject([
        { type: 'Button', props: { key } },
      ]);
    }
    expect(await gaps()).toEqual([0, 1]);

    await ui.press({ key: 'context' });
    await ui.press({ key: 'subagents' });
    expect(await chips()).toMatchObject([chip(' ▼ Context '), chip(' ▶ Subagents ')]);
    expect(await gaps()).toEqual([1, 0]);

    await ui.press({ key: 'context' });
    await ui.press({ key: 'subagents' });
    await ui.unmount();
  }
});

test('the whole pane has three cells of padding at its sides and one above and below', async ($, on) => {
  engine(on);
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  expect(await ui.drawn()).toMatchObject({
    type: 'Box',
    props: { paddingX: 3, paddingY: 1, width: 66 },
  });
  await ui.unmount();
});

/** The coloured parts of the context bar, as [colour, cells]: the row that holds them matches too, and has no colour. */
const barOf = async (ui: {
  findAll: (query: {
    type: string;
    text: RegExp;
  }) => Promise<{ props: Record<string, unknown>; text: string }[]>;
}) =>
  (await ui.findAll({ type: 'Text', text: /^█+$/ }))
    .filter((part) => part.props.color !== undefined)
    .map((part) => [part.props.color, part.text.length]);

test('the closed context is its header, its figures and the bar by category, with no gap between', async ($, on) => {
  engine(on);
  await start($);
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  // What is used fills its share of the bar; the rest of the window is left empty.
  expect(await barOf(ui)).toEqual(STACKED);
  expect((await ui.find({ type: 'Text', text: /^░+$/ }))?.props.color).toBe('subtle');
  expect((await ui.find({ type: 'Text', text: /^░+$/ }))?.text.length).toBe(35);
  expect(await ui.find({ type: 'Text', text: /^System prompt$/ })).toBeUndefined();
  // The figures sit right under the header.
  expect(await ui.find({ type: 'Box', text: /^41% \/ 92%82K \/ 200K$/ })).toMatchObject({
    props: { marginTop: 0 },
  });
  await ui.unmount();
});

test('the context figures turn orange past 65% and red past 85%', async ($, on) => {
  engine(on);
  await start($);
  const measure = (percent: number) =>
    $.session.measure({
      context: { tokens: percent * 2000, window: 200_000, percent },
      rateLimits: [],
      changed: ['context'],
    });
  for (const [percent, color, cells] of [
    [41, 'bashBorder', 25],
    [65, 'bashBorder', 39],
    [66, 'claude', 40],
    [85, 'claude', 51],
    [86, 'error', 52],
  ] as const) {
    await measure(percent);
    const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
    expect(
      (await ui.find({ type: 'Text', text: new RegExp(`^${percent}%$`) }))?.props,
    ).toMatchObject({ color, bold: true });
    expect((await ui.find({ type: 'Text', text: /^ \/ 92%$/ }))?.props.color).toBe(color);
    expect((await ui.find({ type: 'Text', text: /K \/ 200K$/ }))?.props.color).toBe(color);
    // The bar keeps its categories' colours and grows with the fill: that share of its 60 cells.
    const bar = await barOf(ui);
    expect(bar.map((part) => part[0])).toEqual(STACKED.map((part) => part[0]));
    expect(bar.reduce((sum, part) => sum + Number(part[1]), 0)).toBe(cells);
    expect((await ui.find({ type: 'Text', text: /^░+$/ }))?.text.length).toBe(60 - cells);
    await ui.unmount();
  }
});

test('until the window has been broken down, the bar is how full it is', async ($, on) => {
  const { world } = engine(on);
  world.hasBreakdown = false;
  await start($);
  await $.session.measure({
    context: { tokens: 140_000, window: 200_000, percent: 70 },
    rateLimits: [],
    changed: ['context'],
  });
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  expect(await barOf(ui)).toEqual([['claude', 42]]);
  expect((await ui.find({ type: 'Text', text: /^░+$/ }))?.text.length).toBe(18);
  // No reading of where auto-compaction starts either: the percentage stands alone.
  expect(await ui.find({ type: 'Text', text: /^ \/ / })).toBeUndefined();
  await ui.unmount();
});

test('a press on the context header lists the window by category, and another closes it', async ($, on) => {
  engine(on);
  await start($);
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...pane(66), surface });
    await ui.press({ key: 'context' });
    expect(await ui.find({ type: 'Text', text: /^ ▼ Context $/ })).toBeDefined();
    // Opened, a row of space separates the header from the figures.
    expect(await ui.find({ type: 'Box', text: /^41% \/ 92%82K \/ 200K$/ })).toMatchObject({
      props: { marginTop: 1 },
    });
    // The bar is unchanged, and the legend below takes its colours.
    expect(await barOf(ui)).toEqual(STACKED);
    for (const [name, color, figure] of [
      ['System prompt', 'merged', '9K (11%)'],
      ['System tools', 'ide', '18K (22%)'],
      ['Memory files', 'success', '2K (2%)'],
      ['Messages', 'error', '53K (65%)'],
    ] as const) {
      expect((await ui.find({ type: 'Text', text: new RegExp(`^${name}$`) }))?.props.color).toBe(
        color,
      );
      expect((await ui.find({ type: 'Text', text: figure }))?.props.color).toBe('inactive');
    }
    expect(
      await ui.find({ type: 'Text', text: /Free space|Autocompact buffer|deferred/ }),
    ).toBeUndefined();

    await ui.press({ key: 'context' });
    expect(await ui.find({ type: 'Text', text: /^ ▶ Context $/ })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: /^System prompt$/ })).toBeUndefined();
    await ui.unmount();
  }
});

test("the main loop's requests fill the model line, the cache and the token rate", async ($, on) => {
  const { clock } = engine(on);
  on('classic.UserPromptSubmit', () => ({}));
  await start($);
  await $.classic.UserPromptSubmit({ prompt: 'go', permission_mode: 'auto' });
  await $.turn.start({ text: 'go', turnId: 'T1' });
  await step($, clock, { turnId: 'T1', model: 'claude-fable-5-2', effort: 'max' });
  // A subagent's request is none of the main loop's: it moves neither the model line nor the rate.
  await $.agent.spawn(spawn('Look around'));
  await step($, clock, { turnId: 'A1', model: 'claude-sonnet-5-5', agentId: 'a1' });

  const during = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  expect(await during.find({ type: 'Text', text: /^Fable 5\.2$/ })).toBeDefined();
  expect(await during.find({ type: 'Text', text: /^ · max · auto$/ })).toBeDefined();
  expect(await during.find({ type: 'Text', text: /^80% hit \(80% avg\)$/ })).toBeDefined();
  // 150 tokens, uncached input and output, over the request's two seconds.
  expect(await during.find({ type: 'Text', text: /^75\.0$/ })).toBeDefined();
  expect(await during.find({ type: 'Text', text: /^idle$/ })).toBeUndefined();
  // The running turn's clock ticks by itself, with no redraw of the pane.
  expect((await during.find({ type: 'Text', in: 'turn' }))?.text).toBe('0:04');
  await during.advance(3000);
  expect((await during.find({ type: 'Text', in: 'turn' }))?.text).toBe('0:07');
  expect((await during.find({ type: 'Text', in: 'duration' }))?.text).toBe('10:07');
  await during.unmount();

  await $.turn.complete({
    answer: 'done',
    durationMs: 2000,
    isAborted: false,
    turnId: 'T1',
    reason: 'answer',
  });
  const after = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  expect(await after.find({ type: 'Text', text: /^idle$/ })).toBeDefined();
  await after.unmount();
});

test('the clocks show and tick on every surface, those that run no surface module too', async ($, on) => {
  const { clock } = engine(on);
  let ticks = 0;
  on('state.set', { plugin: 'sidebar', key: 'tick' } as const, (_, e, next) => {
    ticks += 1;
    return next(e);
  });
  await start($);
  await $.turn.start({ text: 'go', turnId: 'T1' });
  await $.agent.spawn(spawn('Look around'));
  await clock.advance(60_000);
  const seconds = (text: string | undefined) => {
    const [m, s] = (text ?? '').split(':').map(Number);
    return (m ?? NaN) * 60 + (s ?? NaN);
  };
  for (const [n, surface] of (['terminal', 'desktop', 'vscode', 'mobile'] as const).entries()) {
    const ui = await $.ui.mount({ ...pane(66), surface });
    const clocks = async () =>
      Promise.all(
        ['duration', 'turn', 'lane-clock-a1'].map(async (key) =>
          (await ui.find({ key }))?.type === 'Client'
            ? (await ui.find({ type: 'Text', in: key }))?.text
            : (await ui.find({ type: 'Box', key }))?.text,
        ),
      );
    const before = await clocks();
    // Ten minutes in, the turn and the subagent a minute old, and three seconds more a surface.
    const at = (minutes: number) => `${minutes}:${String(n * 3).padStart(2, '0')}`;
    expect([surface, ...before]).toEqual([surface, at(11), at(1), at(1)]);
    // The surface's own frame clock, where it runs surface modules, and the session's move on together.
    if (surface === 'terminal' || surface === 'desktop') {
      await (ui as Mounted<typeof surface, 'Pane'>).advance(3000);
    }
    await clock.advance(3000);
    const later = await clocks();
    expect(later.map((text, i) => seconds(text) - seconds(before[i]))).toEqual([3, 3, 3]);
    await ui.unmount();
  }
  // The panes on VS Code and mobile ticked; with no pane left that reads it, the tick stops.
  await clock.advance(1000);
  const ticked = ticks;
  expect(ticked).toBeGreaterThan(0);
  await clock.advance(5000);
  expect(ticks).toBe(ticked);
});

const hintRow = (hint: string) => ({
  plugin: 'sidebar',
  component: 'PromptHint' as const,
  props: { isDraft: false, isWorking: false, hint },
});

test("the row under the prompt is the mode, the model and the effort, in place of Claude Code's hints", async ($, on) => {
  const { clock } = engine(on);
  on('classic.UserPromptSubmit', () => ({}));
  // Beneath the sidebar, Claude Code's own row.
  on('ui.render', ($$, e) => {
    const { Text } = $$.ui.resolve(e);

    return <Text>engine</Text>;
  });

  // Before the session has told its model there is nothing to say: the row stays Claude Code's.
  const untold = await $.ui.mount({ ...hintRow('? for shortcuts'), surface: 'terminal' });
  expect((await untold.find({ type: 'Text' }))?.text).toBe('engine');
  await untold.unmount();

  await start($);
  // On the terminal the row goes on to name the project's folder with its branch, and the context's fill.
  const where = (surface: string) =>
    surface === 'terminal' ? ' · /work/dotfiles:personal · 82K (41%)' : '';
  for (const surface of ['terminal', 'desktop'] as const) {
    // Before the first prompt only the model is known.
    const ui = await $.ui.mount({ ...hintRow('? for shortcuts'), surface });
    expect((await ui.find({ type: 'Text' }))?.text).toBe(`Fable 5.2 Anthropic${where(surface)}`);
    await ui.unmount();
  }

  await $.classic.UserPromptSubmit({ prompt: 'go', permission_mode: 'auto' });
  await step($, clock, { turnId: 'T1', model: 'claude-fable-5-2', effort: 'max' });
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...hintRow('? for shortcuts'), surface });
    // The mode is on Claude Code's own pill in front of the row, so the row does not say it.
    expect((await ui.find({ type: 'Text' }))?.text).toBe(
      `Fable 5.2 Anthropic · max${where(surface)}`,
    );
    expect((await ui.find({ type: 'Text', text: /^Anthropic$/ }))?.props.color).toBe('inactive');
    expect((await ui.find({ type: 'Text', text: /^Fable 5\.2$/ }))?.props.color).toBe('text');
    expect((await ui.find({ type: 'Text', text: /^max$/ }))?.props).toMatchObject({
      color: 'warning',
      bold: true,
    });
    expect(
      (await ui.findAll({ type: 'Text', text: /^ · $/ })).map((dot) => dot.props.color),
    ).toEqual(surface === 'terminal' ? ['subtle', 'subtle', 'subtle'] : ['subtle']);
    expect(await ui.find({ type: 'Text', text: /shortcuts|engine/ })).toBeUndefined();
    await ui.unmount();
  }

  // Claude Code's own pill names a mode a shift+tab changed it to: the row does not say it twice.
  const cycled = await $.ui.mount({
    ...hintRow('⏸ plan mode on (shift+tab to cycle)'),
    surface: 'terminal',
  });
  expect((await cycled.find({ type: 'Text' }))?.text).toBe(
    `Fable 5.2 Anthropic · max${where('terminal')}`,
  );
  await cycled.unmount();
});

test("the Fable limit is asked of Anthropic with the session's login, by every session together at most every five minutes", async ($, on) => {
  const { clock, world } = engine(on);
  const shown = async () => {
    const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
    const figure = (await ui.find({ type: 'Text', text: /^(\d+(\.\d)?%|—)$/ }))?.text;
    const fable = (await ui.findAll({ type: 'Text', text: /^(\d+(\.\d)?%|—)$/ })).map(
      (text) => text.text,
    );
    await ui.unmount();
    return [figure, fable.at(-1)];
  };
  await start($);
  // Asked from a timer, off the start itself: nothing yet.
  expect(world.asked).toHaveLength(0);
  await clock.settle();
  // One request, to the usage endpoint, carrying the login by its handle and never the login itself.
  expect(world.asked).toEqual([
    {
      url: 'https://api.anthropic.com/api/oauth/usage',
      init: { headers: { 'anthropic-beta': 'oauth-2025-04-20' }, auth: 'login-1' },
    },
  ]);
  expect((await shown())[1]).toBe('87%');

  // A turn a minute later finds the answer fresh: nothing is asked.
  world.usage = { ...world.usage, text: usageReply(91) };
  await clock.advance(60_000);
  await $.turn.start({ text: 'go', turnId: 'T1' });
  await clock.settle();
  expect(world.asked).toHaveLength(1);
  expect((await shown())[1]).toBe('87%');

  // Five minutes after the asking, the next turn asks again.
  await clock.advance(4 * 60_000);
  await $.turn.complete({
    answer: 'done',
    durationMs: 1000,
    isAborted: false,
    turnId: 'T1',
    reason: 'answer',
  });
  await clock.settle();
  expect(world.asked).toHaveLength(2);
  expect((await shown())[1]).toBe('91%');

  // A refusal keeps the last figure, and waits its five minutes like any asking.
  world.usage = { status: 403, ok: false, headers: {}, text: '' };
  await clock.advance(5 * 60_000);
  await $.turn.start({ text: 'go', turnId: 'T2' });
  await clock.settle();
  expect(world.asked).toHaveLength(3);
  await $.turn.complete({
    answer: 'done',
    durationMs: 1000,
    isAborted: false,
    turnId: 'T2',
    reason: 'answer',
  });
  await clock.settle();
  expect(world.asked).toHaveLength(3);
  expect((await shown())[1]).toBe('91%');
});

test('with no first-party login there is nothing to ask the Fable limit with', async ($, on) => {
  const { clock, world } = engine(on);
  world.login = null;
  await start($);
  await clock.settle();
  expect(world.asked).toHaveLength(0);
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  // Its cell says so with a dash, beside the 7d limit's figure.
  expect((await ui.find({ type: 'Text', text: /^Fable Limit$/ }))?.props.color).toBe('inactive');
  expect(await ui.find({ type: 'Text', text: /^87%$/ })).toBeUndefined();
  await ui.unmount();
});

test('the uncommitted lines are counted again after a tool that can change the tree', async ($, on) => {
  const { clock, world } = engine(on);
  await start($);
  world.unstaged = ' 4 files changed, 120 insertions(+), 80 deletions(-)';
  await $.tool.call({ tool: 'Read', file_path: '/work/dotfiles/install.sh' });
  const before = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  expect(await before.find({ type: 'Text', text: /^\+93,-72$/ })).toBeDefined();
  await before.unmount();

  await $.tool.call({
    tool: 'Edit',
    file_path: '/work/dotfiles/install.sh',
    old_string: 'a',
    new_string: 'b',
  });
  // The count is taken once the tool's answer has gone on, not before it.
  await clock.settle();
  const after = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  expect(await after.find({ type: 'Text', text: /^\+121,-80$/ })).toBeDefined();
  await after.unmount();
});

test('outside a repository the pane names the folder, and says what it cannot count with a dash', async ($, on) => {
  const { clock, world } = engine(on);
  world.isRepo = false;
  world.root = '/tmp/scratch';
  await start($);
  await clock.settle();
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  // No repository: the folder's own name, and no branch to be on.
  expect(await ui.find({ type: 'Text', text: /^scratch$/ })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: /^ on $/ })).toBeUndefined();
  // The cache, the changes and the token rate have nothing to show.
  expect(await ui.findAll({ type: 'Text', text: /^—$/ })).toHaveLength(3);
  await ui.unmount();
});

test('a session in a linked worktree names the worktree after its branch', async ($, on) => {
  const { world } = engine(on);
  world.revParse =
    '/work/dotfiles/.claude/worktrees/sidebar-test\n/work/dotfiles/.git\nworktree-sidebar-test';
  await start($);
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  expect(
    await ui.find({
      type: 'Text',
      text: /^dotfiles on \uE0A0 worktree-sidebar-test · worktree sidebar-test$/,
    }),
  ).toBeDefined();
  await ui.unmount();
});

type Part = { first: number; last: number; of: number };

/** A row of the transcript as it draws one of the person's prompts; `onScreen` the part the viewport shows. */
const message = (id: string, text: string, onScreen: Part | null) => ({
  plugin: 'sidebar',
  component: 'UserMessage' as const,
  requestId: id,
  props: { text, origin: { kind: 'composer' as const }, isExpanded: false, onScreen },
});

test('the prompts the transcript draws make a rail: a thick tick on the one being read, and a press jumps to one', async ($, on) => {
  const { clock } = engine(on);
  await start($);
  // The transcript draws three prompts, the first scrolled away above the other two.
  const p1 = await $.ui.mount({
    ...message('p1', 'Explain what a debounce function is', null),
    surface: 'terminal',
  });
  const p2 = await $.ui.mount({
    ...message('p2', 'Write a TypeScript\n  implementation', { first: 0, last: 2, of: 3 }),
    surface: 'terminal',
  });
  const p3 = await $.ui.mount({
    ...message('p3', 'Add a leading-edge option', { first: 0, last: 2, of: 3 }),
    surface: 'terminal',
  });
  // On the terminal a prompt is its text alone in a rounded box in the accent's colour.
  expect(await p2.find({ type: 'Box', key: 'prompt-box' })).toMatchObject({
    props: { borderStyle: 'round', borderColor: 'bashBorder' },
  });
  expect(
    await p2.find({ type: 'Text', text: /^Write a TypeScript\n {2}implementation$/ }),
  ).toBeDefined();
  // A background task's notification is a user row too, and no prompt.
  const notice = await $.ui.mount({
    plugin: 'sidebar',
    component: 'UserMessage',
    requestId: 'n1',
    surface: 'terminal',
    props: {
      text: 'Agent "Ping 1" finished',
      origin: { kind: 'task-notification' },
      isExpanded: false,
      onScreen: { first: 0, last: 1, of: 2 },
    },
  });
  // A drawing writes nothing: the rail is brought up to date right after it.
  await clock.settle();

  const rowsOf = async (ui: {
    findAll: (query: {
      type: string;
    }) => Promise<{ key: string | undefined; children: unknown[] }[]>;
  }) =>
    (await ui.findAll({ type: 'Button' }))
      .filter((button) => button.key?.startsWith('prompt-'))
      .map((button) => [button.key, button.children]);
  const row = (text: string, isRead: boolean) => [
    {
      type: 'Text',
      props: { color: isRead ? 'text' : 'inactive', bold: isRead },
      hover: { color: 'inactive', backgroundColor: 'inverseText', inverse: true },
      children: [text],
    },
  ];

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...pane(66), surface });
    // Closed: the header with how many there are, and the one being read alone: the topmost on screen.
    expect(await ui.find({ type: 'Text', text: /^ ▶ Prompts $/ })).toBeDefined();
    expect(await rowsOf(ui)).toMatchObject([
      ['prompt-p2', row('━ Write a TypeScript implementation', true)],
    ]);

    await ui.press({ key: 'prompts' });
    expect(await ui.find({ type: 'Text', text: /^ ▼ Prompts $/ })).toBeDefined();
    expect(await rowsOf(ui)).toMatchObject([
      ['prompt-p1', row('─ Explain what a debounce function is', false)],
      ['prompt-p2', row('━ Write a TypeScript implementation', true)],
      ['prompt-p3', row('─ Add a leading-edge option', false)],
    ]);
    // Each row sits alone in a keyed Box, as a header's chip does: where the pointer lights it.
    expect((await ui.find({ type: 'Box', key: 'prompt-p1-row' }))?.children).toMatchObject([
      { type: 'Button', props: { key: 'prompt-p1' } },
    ]);
    await ui.press({ key: 'prompts' });
    await ui.unmount();
  }

  // Scrolling down: the second prompt leaves by the top, and the third is the topmost left on screen.
  await p2.redraw({
    ...message('p2', 'Write a TypeScript\n  implementation', { first: 2, last: 2, of: 3 }).props,
  });
  await p2.redraw({ ...message('p2', 'Write a TypeScript\n  implementation', null).props });
  await clock.settle();
  const reading = async () => {
    const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
    const keys = (await rowsOf(ui)).map(([key]) => key);
    await ui.unmount();
    return keys;
  };
  expect(await reading()).toEqual(['prompt-p3']);
  // Scrolling back up past it: the third leaves by the bottom, and what is read is the one before it.
  await p3.redraw({
    ...message('p3', 'Add a leading-edge option', { first: 0, last: 0, of: 3 }).props,
  });
  await p3.redraw({ ...message('p3', 'Add a leading-edge option', null).props });
  await clock.settle();
  expect(await reading()).toEqual(['prompt-p2']);

  // A press on a row asks the engine to scroll the transcript to that prompt. The kit has no
  // transcript to scroll and says so, which is as far as a test can follow the press.
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  await ui.press({ key: 'prompts' });
  const jumped = await ui.press({ key: 'prompt-p1' }).then(
    () => 'scrolled',
    (error: unknown) => String(error),
  );
  expect(jumped).toContain('no implementation for ui.scroll');
  await ui.unmount();
  for (const drawn of [p1, p2, p3, notice]) {
    await drawn.unmount();
  }
});

test('a long rail draws a window around the prompt being read, and a /clear empties it', async ($, on) => {
  const { clock } = engine(on);
  await start($);
  for (let i = 1; i <= 20; i += 1) {
    await $.ui.mount({
      ...message(`p${i}`, `prompt ${i}`, i === 12 ? { first: 0, last: 1, of: 2 } : null),
      surface: 'terminal',
    });
  }
  await clock.settle();
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  await ui.press({ key: 'prompts' });
  const keys = (await ui.findAll({ type: 'Button' }))
    .map((button) => button.key)
    .filter((key) => key?.startsWith('prompt-'));
  // Eight rows, the one on screen among them, and how many lie either side.
  expect(keys).toEqual([
    'prompt-p8',
    'prompt-p9',
    'prompt-p10',
    'prompt-p11',
    'prompt-p12',
    'prompt-p13',
    'prompt-p14',
    'prompt-p15',
  ]);
  expect(await ui.find({ type: 'Text', text: /^\+7 earlier$/ })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: /^\+5 later$/ })).toBeDefined();
  expect((await ui.find({ type: 'Text', text: /^20$/ }))?.props.color).toBe('inactive');
  await ui.unmount();

  await $.session.end({ reason: 'clear', sessionId: 's' } as never);
  const cleared = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  expect(await cleared.find({ type: 'Text', text: /^no prompts yet$/ })).toBeDefined();
  expect(await cleared.find({ type: 'Text', text: /^0$/ })).toBeDefined();
  await cleared.unmount();
});

test('the subagents are counted and drawn as a timeline with their agent type, model, effort and context', async ($, on) => {
  const { clock, world } = engine(on);
  // The session has a transcript, and so its subagents theirs beside it: the first one's holds a
  // response, the second's none yet.
  on('session.id', () => ({ value: 'session-1' }));
  await start($);
  world.responses.a1 = response('medium', 2, 4309, 2388);
  await $.agent.spawn(spawn('Inventory AX rows in the tiling config', 'general-purpose'));
  await clock.advance(60_000);
  // While it runs its transcript is read every few seconds: the pane has its figures before it ends.
  const running = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  expect(await running.find({ type: 'Text', text: /^7K$/ })).toBeDefined();
  await running.unmount();
  await $.agent.spawn(spawn('Remove AX rows'));
  await clock.advance(60_000);
  // The run's own account names the model that answered: not the one it was started on.
  const usage = {
    input_tokens: 2,
    output_tokens: 52,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 14_041,
    model: 'claude-opus-5-5',
  };
  await $.turn.complete({
    answer: 'ok',
    durationMs: 120_000,
    isAborted: false,
    turnId: 'A1',
    agentId: 'a1',
    reason: 'answer',
    usage,
  });
  // The one that ended is read once more, for the figures it ended on.
  world.responses.a1 = response('medium', 2, 12_000, 2041);
  await clock.settle();

  // Closed by a press: the counts alone. Another opens it again.
  const closed = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  expect(await closed.find({ key: 'lane-a1' })).toBeDefined();
  await closed.press({ key: 'subagents' });
  expect(await closed.find({ type: 'Text', text: /^ ▶ Subagents $/ })).toBeDefined();
  for (const count of ['● 1 run', '✓ 1 done', '✕ 0 errors']) {
    expect(await closed.find({ type: 'Text', text: new RegExp(`^${count}$`) })).toBeDefined();
  }
  expect(await closed.find({ key: 'lane-a1' })).toBeUndefined();
  await closed.press({ key: 'subagents' });
  await closed.unmount();

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...pane(66), surface });
    // A lane a subagent, the first spawned at the top, numbered for the keyboard. Its name is cut to
    // its label column: 19 of the body's 64 cells, less the number's three.
    expect((await ui.find({ key: 'lane-a1' }))?.props).toMatchObject({
      hotkey: '1',
      label: 'Inventory AX r…',
    });
    expect((await ui.find({ key: 'lane-a2' }))?.props).toMatchObject({
      hotkey: '2',
      label: 'Remove AX rows',
    });
    // Its glyph and its run take its kind's colour in the counts above; the run sits on a shared axis
    // of 34 cells, two minutes long: the first ran all of it, the second its last minute.
    expect((await ui.find({ type: 'Text', text: /^✓$/ }))?.props.color).toBe('success');
    expect((await ui.find({ type: 'Text', text: /^◐$/ }))?.props.color).toBe('warning');
    const runs = (await ui.findAll({ type: 'Text', text: /^━+$/ })).filter(
      (run) => run.props.color !== undefined,
    );
    expect(runs.map((run) => [run.props.color, run.text.length])).toEqual([
      ['success', 31],
      ['warning', 16],
    ]);
    expect(await ui.find({ type: 'Text', text: /^2:00$/ })).toBeDefined();
    // Under each name: the agent type, the model and the effort, and at the row's end how full
    // the subagent's context is. One whose transcript holds no response yet says neither.
    expect(
      (await ui.find({ type: 'Text', text: /^general-purpose · Opus 5\.5 · medium$/ }))?.props
        .color,
    ).toBe('inactive');
    expect(
      (await ui.find({ type: 'Box', text: /^general-purpose · Opus 5\.5 · medium14K$/ }))?.props,
    ).toMatchObject({ justifyContent: 'space-between' });
    expect((await ui.find({ type: 'Text', text: /^14K$/ }))?.props.color).toBe('inactive');
    expect(await ui.find({ type: 'Text', text: /^explore · Sonnet 5\.5$/ })).toBeDefined();
    expect(await ui.find({ type: 'Box', text: /^explore · Sonnet 5\.5$/ })).toBeDefined();
    expect(await ui.find({ key: 'main' })).toBeUndefined();

    await ui.press({ key: 'lane-a2' });
    await ui.press({ key: 'lane-a1' });
    expect(world.viewed.splice(0)).toEqual(['a2', 'a1']);
    await ui.unmount();
  }

  // The running one's clock ticks by itself.
  const ticking = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  expect((await ticking.find({ type: 'Text', in: 'lane-clock-a2' }))?.text).toBe('1:00');
  await ticking.unmount();

  // While a subagent's transcript is in view its lane is marked, and one press goes back.
  const ui = await $.ui.mount({ ...pane(66, 'a2'), surface: 'terminal' });
  expect((await ui.find({ type: 'Text', text: /^▶$/ }))?.props).toMatchObject({
    color: 'warning',
    bold: true,
  });
  expect(await ui.find({ type: 'Text', text: /^◐$/ })).toBeUndefined();
  await ui.press({ key: 'main' });
  expect(world.viewed).toEqual([undefined]);
  await ui.unmount();
});

test('a /clear starts the counters, the context and the subagents over', async ($, on) => {
  const { clock } = engine(on);
  await start($);
  await $.agent.spawn(spawn('Look around'));
  await step($, clock, { turnId: 'T1', model: 'claude-fable-5-2' });
  await $.session.end({ reason: 'clear', sessionId: 's' } as never);
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  expect(await ui.find({ type: 'Text', text: /^● 0 run$/ })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: /^— \/ 200K$/ })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: /hit/ })).toBeUndefined();
  expect(await ui.find({ type: 'Text', text: /^Fable 5\.2$/ })).toBeDefined();
  await ui.unmount();
});

test('the timeline draws as many lanes as the pane has room for, the latest subagents', async ($, on) => {
  const { clock } = engine(on);
  await start($);
  // With nothing to draw, it says so.
  const empty = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  expect(await empty.find({ type: 'Text', text: /^no subagents yet$/ })).toBeDefined();
  await empty.unmount();

  for (let i = 1; i <= 14; i += 1) {
    await $.agent.spawn(spawn(`task ${i}`));
    await clock.advance(1000);
  }
  const drawnIn = async (bodyRows: number) => {
    const ui = await $.ui.mount({ ...pane(66, undefined, bodyRows), surface: 'terminal' });
    const laneKeys = (await ui.findAll({ type: 'Button' })).filter((button) =>
      button.key?.startsWith('lane-'),
    );
    const earlier = (await ui.find({ type: 'Text', text: /^\+\d+ earlier$/ }))?.text;
    await ui.unmount();
    return [
      laneKeys.length,
      laneKeys[0]?.key,
      laneKeys[0]?.props.hotkey,
      laneKeys.at(-1)?.key,
      laneKeys.at(-1)?.props.hotkey,
      earlier,
    ];
  };
  // The rest of the pane takes 23 rows, and a subagent two. A tall pane draws nine at most, a lane a digit,
  expect(await drawnIn(80)).toEqual([9, 'lane-a6', '1', 'lane-a14', '9', '+5 earlier']);
  // a shorter one what fits,
  expect(await drawnIn(33)).toEqual([5, 'lane-a10', '1', 'lane-a14', '5', '+9 earlier']);
  // and none under three: the pane scrolls.
  expect(await drawnIn(20)).toEqual([3, 'lane-a12', '1', 'lane-a14', '3', '+11 earlier']);
});

test('a pasted image is found by its tag, and its thumbnail is the BMP in half blocks', () => {
  expect(imagesIn('compare [Image #2] with [Image #11], then [Image #2] again')).toEqual([2, 11]);
  expect(imagesIn('no image here')).toEqual([]);
  expect([...fromBase64(toBase64(Uint8Array.of(1, 2, 3, 4, 250)))]).toEqual([1, 2, 3, 4, 250]);

  // Two pixels wide and three tall, 24 bits a pixel, stored bottom-up with each row padded to 4 bytes.
  const header = new Uint8Array(54);
  const view = new DataView(header.buffer);
  header.set([0x42, 0x4d]);
  view.setUint32(10, 54, true);
  view.setInt32(18, 2, true);
  view.setInt32(22, 3, true);
  view.setUint16(28, 24, true);
  const row = (a: number[], b: number[]) => [...a, ...b, 0, 0];
  const red = [0, 0, 255];
  const green = [0, 255, 0];
  const blue = [255, 0, 0];
  const white = [255, 255, 255];
  const bmp = Uint8Array.of(
    ...header,
    ...row(blue, blue),
    ...row(green, white),
    ...row(red, white),
  );
  const thumb = thumbOf(bmp);
  expect(thumb).toMatchObject({ columns: 2, rows: 2 });
  // A cell is the pixel above as ink and the one below as ground; a row with no pixel below has no ground.
  expect([...new Uint32Array(fromBase64(thumb?.cells ?? '').buffer)]).toEqual([
    0x2580, 0xff0000, 0x00ff00, 0x2580, 0xffffff, 0xffffff, 0x2580, 0x0000ff, 0x01000000, 0x2580,
    0x0000ff, 0x01000000,
  ]);
  expect(thumbOf(Uint8Array.of(1, 2, 3))).toBeNull();
  // A picture keeps its shape in cells twice as tall as wide; a very wide one is held to the width.
  expect(tileOf(1160, 554, 8, 80)).toEqual({ columns: 34, rows: 8 });
  expect(tileOf(362, 45, 8, 80)).toEqual({ columns: 80, rows: 5 });
  // A taller cell needs more columns for the same shape.
  expect(tileOf(100, 100, 8, 80, 3)).toEqual({ columns: 24, rows: 8 });
});

test('the MCP servers the session has tools from are listed in the pane, with how many each', async ($, on) => {
  expect(
    serversOf([
      'Read',
      'mcp__grep__searchGitHub',
      'mcp__context7__query-docs',
      'mcp__context7__resolve-library-id',
    ]),
  ).toEqual([
    { name: 'context7', tools: 2 },
    { name: 'grep', tools: 1 },
  ]);
  // A plugin's server goes by its own name.
  expect(serversOf(['mcp__plugin_playwright_playwright__browser_click'])).toEqual([
    { name: 'playwright', tools: 1 },
  ]);
  engine(on);
  on('tool.list', () => ({
    value: [
      { name: 'Read', description: '', mcp: false },
      { name: 'mcp__context7__query-docs', description: '', mcp: true },
    ],
  }));
  await start($);
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  // Closed until a press: its header, with how many servers there are.
  expect(await ui.find({ type: 'Text', text: /^ ▶ MCP $/ })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: /^• context7$/ })).toBeUndefined();
  await ui.press({ key: 'mcp' });
  expect(await ui.find({ type: 'Text', text: /^ ▼ MCP $/ })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: /^• context7$/ })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: /^1 tool$/ })).toBeDefined();
  await ui.press({ key: 'mcp' });
  await ui.unmount();
});

// ---------------------------------------------------------------- more of the pane and its rows

test('the /sidebar command opens the pane, and says why when it has to wait', async ($, on) => {
  const { world } = engine(on);
  await start($);
  const run = () =>
    $.command.run({ command: 'sidebar', args: '', origin: { kind: 'composer' } } as never);
  expect(await run()).toMatchObject({ text: 'Sidebar opened.' });
  world.opened = { isPlaced: false, reason: 'the terminal is 90 columns wide' };
  expect(await run()).toMatchObject({
    text: 'Sidebar is waiting: the terminal is 90 columns wide',
  });
});

const above = (isWorking: boolean, hasSurvey = false) => ({
  plugin: 'sidebar',
  component: 'AbovePrompt' as const,
  props: {
    hasSurvey,
    isCollapsed: false,
    isWorking,
    maxRows: 10,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
});

/**
 * What the sidebar draws in the band above the prompt, as its texts. The band is a site every mod
 * shares, so Claude Code's own row (the test's `engine`) is drawn beneath it either way.
 */
const bandOf = async (
  $: Engine,
  isWorking = true,
  surface: 'terminal' | 'desktop' = 'terminal',
) => {
  const ui = await $.ui.mount({ ...above(isWorking), surface });
  const texts = (await ui.findAll({ type: 'Text' }))
    .map((text) => text.text)
    .filter((text) => text !== 'engine');
  await ui.unmount();
  return texts;
};

test('the prompts typed over a running turn are listed above the prompt until the turn takes them in', async ($, on) => {
  engine(on);
  on('ui.render', ($$, e) => {
    const { Text } = $$.ui.resolve(e);

    return <Text>engine</Text>;
  });
  on('prompt.submit', (_$, e) => (e.text === 'drop me' ? { drop: 'refused' } : { text: e.text }));
  await start($);
  const submit = (text: string, turnId?: string) =>
    $.prompt.submit({
      text,
      origin: { kind: 'composer' },
      wait: false,
      ...(turnId === undefined ? {} : { turnId }),
    } as never);
  const append = (text: string, door: string, extra: object = {}) =>
    $.session.append({
      message: { type: 'user', content: [{ type: 'text', text }] },
      door,
      origin: { kind: 'composer' },
      uuid: `u-${text}`,
      ...extra,
    } as never);

  // Nothing waits: the band is Claude Code's.
  expect(await bandOf($)).toEqual([]);
  await submit('  and run the tests  ', 'T1');
  await submit('ok', 'T1');
  // A prompt a hook beneath refused never waits.
  await submit('drop me', 'T1');
  expect(await bandOf($)).toEqual(['Queued prompts', '· and run the tests', '· ok']);
  // Only while a turn runs, only on the terminal, and not over a survey.
  expect(await bandOf($, false)).toEqual([]);
  expect(await bandOf($, true, 'desktop')).toEqual([]);
  const survey = await $.ui.mount({ ...above(true, true), surface: 'terminal' });
  expect(await survey.find({ type: 'Text', text: /Queued/ })).toBeUndefined();
  await survey.unmount();

  // A subagent's row is none of the person's.
  await append('and run the tests', 'prompt', { agentId: 'a1' });
  expect(await bandOf($)).toHaveLength(3);
  // Handed to the running turn in the engine's framing: a prompt long enough to tell is found in it.
  await $.session.append({
    message: {
      type: 'attachment',
      name: 'queued_command',
      content: [{ type: 'text', text: 'The user sent: and run the tests (ok)' }],
    },
    door: 'attachment',
    origin: { kind: 'composer' },
    uuid: 'u-q',
  } as never);
  // A short one is in too many rows to be looked for inside one: only its own row takes it.
  expect(await bandOf($)).toEqual(['Queued prompts', '· ok']);
  await append('ok', 'prompt');
  expect(await bandOf($)).toEqual([]);

  // A prompt typed while nothing runs finds the queue empty: one still marked waiting was taken in unseen.
  await submit('lost in the queue', 'T2');
  expect(await bandOf($)).toEqual(['Queued prompts', '· lost in the queue']);
  await submit('a new turn');
  expect(await bandOf($)).toEqual([]);
});

test('the images pasted into the draft are previewed above the prompt as half-block thumbnails', async ($, on) => {
  const { clock, world } = engine(on);
  const draft = { text: '' };
  on('session.id', () => ({ value: 'session-1' }));
  on('prompt.read', () => ({ value: { text: draft.text, cursor: 0 } }));
  const folder = '/private/tmp/claude-501/proj/session-1';
  world.scripts.push(
    [/ls -d .* session-1$/, folder],
    [new RegExp(`images/"\\$1"\\.\\* .* ${folder} 1$`), `${folder}/images/1.png`],
    [/images\/"\$1"/, ''],
    [/^sips /, ''],
  );
  // A one-pixel-wide, two-tall 24-bit BMP, bottom-up: blue over red as stored, so red on top.
  const header = new Uint8Array(54);
  const view = new DataView(header.buffer);
  header.set([0x42, 0x4d]);
  view.setUint32(10, 54, true);
  view.setInt32(18, 1, true);
  view.setInt32(22, 2, true);
  view.setUint16(28, 24, true);
  world.files[`${folder}/sidebar-thumb-1.bmp`] = toBase64(
    Uint8Array.of(...header, 255, 0, 0, 0, 0, 0, 255, 0),
  );
  on('ui.render', ($$, e) => {
    const { Text } = $$.ui.resolve(e);

    return <Text>engine</Text>;
  });
  await start($);
  expect(await bandOf($, false)).toEqual([]);

  // A paste raises no event: the prompt box is read every 200 ms.
  draft.text = 'what is wrong in [Image #1] and [Image #2]?';
  await clock.advance(200);
  const ui = await $.ui.mount({ ...above(false), surface: 'terminal' });
  expect((await ui.find({ key: 'image-1' }))?.props).toMatchObject({ columns: 1, rows: 1 });
  expect(await ui.find({ type: 'Text', text: /^#1$/ })).toBeDefined();
  // An image whose file cannot be found says so under its number.
  expect(await ui.find({ key: 'image-2' })).toBeUndefined();
  expect(await ui.find({ type: 'Text', text: /^no preview$/ })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: /^#2$/ })).toBeDefined();
  await ui.unmount();

  // Sent or cleared, the draft names no image and the band is Claude Code's again.
  draft.text = '';
  await clock.advance(200);
  expect(await bandOf($, false)).toEqual([]);
});

test('in a terminal that draws pictures, a pasted image is previewed as the picture itself', async ($, on) => {
  const { clock, world } = engine(on);
  const draft = { text: '' };
  mock.env(on, { TERM_PROGRAM: 'Ghostty' });
  on('session.id', () => ({ value: 'session-2' }));
  on('prompt.read', () => ({ value: { text: draft.text, cursor: 0 } }));
  const folder = '/tmp/claude-501/proj/session-2';
  world.scripts.push(
    [/ls -d .* session-2$/, folder],
    [/images\/"\$1"/, `${folder}/images/3.jpeg`],
    [/^sips -g pixelWidth/, `${folder}/images/3.jpeg\n  pixelWidth: 1160\n  pixelHeight: 554`],
    [/^sips /, ''],
  );
  on('ui.render', ($$, e) => {
    const { Text } = $$.ui.resolve(e);

    return <Text>engine</Text>;
  });
  await start($);
  draft.text = '[Image #3]';
  await clock.advance(200);
  const ui = await $.ui.mount({ ...above(false), surface: 'terminal' });
  // Not a PNG, so made one beside the images, in cells 2.85 times as tall as wide.
  expect((await ui.find({ key: 'image-3' }))?.props).toMatchObject({
    source: { file: `${folder}/sidebar-thumb-3.png`, format: 'png' },
    columns: 48,
    rows: 8,
    alt: '[Image #3]',
  });
  await ui.unmount();
});

test('in the default permission mode the row under the prompt names it, and the home folder is told as ~', async ($, on) => {
  engine(on);
  mock.env(on, { HOME: '/work' });
  on('classic.UserPromptSubmit', () => ({}));
  on('ui.render', ($$, e) => {
    const { Text } = $$.ui.resolve(e);

    return <Text>engine</Text>;
  });
  await start($);
  await $.classic.UserPromptSubmit({ prompt: 'go', permission_mode: 'default' });
  const ui = await $.ui.mount({ ...hintRow('? for shortcuts'), surface: 'terminal' });
  expect((await ui.find({ type: 'Text' }))?.text).toBe(
    'Default · Fable 5.2 Anthropic · ~/dotfiles:personal · 82K (41%)',
  );
  expect((await ui.find({ type: 'Text', text: /^Default$/ }))?.props).toMatchObject({
    color: 'bashBorder',
    bold: true,
  });
  await ui.unmount();
  // A shift+tab to another mode names it on Claude Code's own pill: the row leaves it out.
  const cycled = await $.ui.mount({
    ...hintRow('⏵⏵ accept edits on (shift+tab to cycle)'),
    surface: 'terminal',
  });
  expect((await cycled.find({ type: 'Text' }))?.text).toBe(
    'Fable 5.2 Anthropic · ~/dotfiles:personal · 82K (41%)',
  );
  await cycled.unmount();
});

test('the sandbox cell says when the sandbox is off, and when bash asks or the escape hatch is shut', async ($, on) => {
  const { clock, world } = engine(on);
  world.settings = {};
  await start($);
  const sandboxIn = async () => {
    const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
    const off = await ui.find({ type: 'Text', text: /^off$/ });
    const on = await ui.find({ type: 'Text', text: /^on · / });
    await ui.unmount();
    return [off?.props.color, on?.text];
  };
  expect(await sandboxIn()).toEqual(['warning', undefined]);
  world.settings = {
    sandbox: { enabled: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false },
  };
  await $.turn.start({ text: 'go', turnId: 'T1' });
  await $.turn.complete({
    answer: '',
    durationMs: 1,
    isAborted: false,
    turnId: 'T1',
    reason: 'answer',
  });
  // The settings are read again at a turn's edges, once the event has gone on.
  await clock.settle();
  expect(await sandboxIn()).toEqual([undefined, 'on · bash asks · escape hatch off']);
});

test('the 7d limit and the Fable limit turn yellow at 75% and red at 90%, and an unknown reset is left out', async ($, on) => {
  const { clock, world } = engine(on);
  world.usage = { ...world.usage, text: usageReply(92) };
  await start($);
  await clock.settle();
  const cells = async () => {
    const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
    // The context's figure first, then the 7d limit's, then the Fable limit's.
    const [, week, fableCell] = await ui.findAll({
      type: 'Text',
      text: /^\d+%( · resets in .*)?$/,
    });
    await ui.unmount();
    return [week?.text, week?.props.color, fableCell?.text, fableCell?.props.color];
  };
  await $.session.measure({
    context: { tokens: 82_000, window: 200_000, percent: 41 },
    rateLimits: [{ kind: 'seven_day', percentUsed: 80 }],
    changed: ['context'],
  });
  expect(await cells()).toEqual(['80%', 'warning', '92%', 'error']);
});

test('opened before the window has been broken down, the context says so', async ($, on) => {
  const { world } = engine(on);
  world.hasBreakdown = false;
  await start($);
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  await ui.press({ key: 'context' });
  expect((await ui.find({ type: 'Text', text: /^no breakdown yet$/ }))?.props.color).toBe('subtle');
  await ui.press({ key: 'context' });
  await ui.unmount();
});

test('a session with no cost reading shows a dash for it, and a server of many tools counts them in the plural', async ($, on) => {
  engine(on);
  on('tool.list', () => ({
    value: [
      { name: 'mcp__grep__a', description: '', mcp: true },
      { name: 'mcp__grep__b', description: '', mcp: true },
    ],
  }));
  await start($);
  await $.session.measure({
    context: { tokens: 1000, window: 200_000, percent: 1 },
    rateLimits: [],
    cost: undefined,
    changed: ['context'],
  } as never);
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  await ui.press({ key: 'mcp' });
  expect(await ui.find({ type: 'Text', text: /^2 tools$/ })).toBeDefined();
  await ui.press({ key: 'mcp' });
  await ui.unmount();
});

test('a subagent that was stopped or failed is drawn in red, and one sent a message runs again', async ($, on) => {
  const { clock } = engine(on);
  await start($);
  for (const name of ['first', 'second', 'third']) {
    await $.agent.spawn(spawn(name));
  }
  await clock.advance(30_000);
  const end = (agentId: string, reason: 'answer' | 'aborted' | 'error') =>
    $.turn.complete({
      answer: '',
      durationMs: 1,
      isAborted: reason === 'aborted',
      turnId: `A-${agentId}`,
      agentId,
      reason,
    } as never);
  await end('a1', 'aborted');
  await end('a2', 'error');
  const glyphs = async () => {
    const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
    const found = (await ui.findAll({ type: 'Text', text: /^[◐✓✗■]$/ })).map((g) => [
      g.text,
      g.props.color,
    ]);
    const counts = (
      await ui.findAll({ type: 'Text', text: /^(● \d+ run|✓ \d+ done|✕ \d+ errors)$/ })
    ).map((t) => t.text);
    await ui.unmount();
    return [found, counts];
  };
  expect(await glyphs()).toEqual([
    [
      ['■', 'error'],
      ['✗', 'error'],
      ['◐', 'warning'],
    ],
    ['● 1 run', '✓ 0 done', '✕ 2 errors'],
  ]);
  // A message to the stopped one starts it again: its card runs, from where it first started.
  await $.turn.start({ text: 'carry on', turnId: 'A-a1b', agentId: 'a1' } as never);
  expect((await glyphs())[1]).toEqual(['● 2 run', '✓ 0 done', '✕ 1 errors']);
});

test('a refused spawn gets no card, and a resumed agent keeps its own', async ($, on) => {
  const { clock, world } = engine(on);
  await start($);
  world.spawnDenied = 'no agents today';
  await $.agent.spawn(spawn('refused')).catch(() => undefined);
  world.spawnDenied = undefined;
  await $.agent.spawn(spawn('resumable'));
  await clock.advance(60_000);
  await $.turn.complete({
    answer: '',
    durationMs: 1,
    isAborted: false,
    turnId: 'A1',
    agentId: 'a1',
    reason: 'answer',
  } as never);
  await clock.advance(60_000);
  // Resumed by its id: running again, still from its first spawn two minutes ago.
  world.agentIds.push('a1');
  await $.agent.spawn(spawn('resumed'));
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  const lanesDrawn = (await ui.findAll({ type: 'Button' })).filter((b) =>
    b.key?.startsWith('lane-'),
  );
  expect(lanesDrawn.map((b) => [b.key, b.props.label])).toEqual([['lane-a1', 'resumable']]);
  expect((await ui.find({ type: 'Text', in: 'lane-clock-a1' }))?.text).toBe('2:00');
  expect(await ui.find({ type: 'Text', text: /^● 1 run$/ })).toBeDefined();
  await ui.unmount();
});

test('a press on a lane the main view cannot show tells the person why', async ($, on) => {
  const { world } = engine(on);
  await start($);
  await $.agent.spawn(spawn('Look around'));
  world.viewDenied = 'no agent holds the id';
  const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
  await ui.press({ key: 'lane-a1' });
  expect(world.toasts).toEqual(['sidebar: no agent holds the id']);
  await ui.unmount();
});

test('a resume starts the session over as a /clear does, and any other end keeps it', async ($, on) => {
  const { clock } = engine(on);
  await start($);
  await $.agent.spawn(spawn('Look around'));
  await step($, clock, { turnId: 'T1', model: 'claude-fable-5-2' });
  const counted = async () => {
    const ui = await $.ui.mount({ ...pane(66), surface: 'terminal' });
    const run = (await ui.find({ type: 'Text', text: /^● \d+ run$/ }))?.text;
    const hit = (await ui.find({ type: 'Text', text: /hit/ }))?.text;
    await ui.unmount();
    return [run, hit];
  };
  await $.session.end({ reason: 'other', sessionId: 's' } as never);
  expect(await counted()).toEqual(['● 1 run', '80% hit (80% avg)']);
  await $.session.end({ reason: 'resume', sessionId: 's' } as never);
  expect(await counted()).toEqual(['● 0 run', undefined]);
});
