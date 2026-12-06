import { describe, expect, test } from 'bun:test';

import type { LanguageModelV3StreamPart } from '@ai-sdk/provider';

import {
  permissionChecks,
  permissionOutcome,
  PROMPT_MARK,
  shellCommands,
  TurnStream,
  typedPrompts,
  type HostMessage,
} from '../src/turn.js';

const typed = (id: string, text: string, extra: unknown[] = []): HostMessage => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }, ...extra],
  metadata: { [PROMPT_MARK]: true },
});
const added = (id: string, text: string): HostMessage => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }],
});
const answer: HostMessage = {
  id: 'msg_a',
  role: 'assistant',
  content: [{ type: 'text', text: 'first answer' }],
};

describe('typedPrompts', () => {
  test('sends the newest submitted message as it is, without earlier turns', () => {
    const message = typed('msg_3', '§3§ look at this', [
      {
        type: 'media',
        media: { source: { type: 'base64', data: 'AQID', mediaType: 'image/png' } },
        filename: 'shot.png',
      },
      {
        type: 'media',
        media: { source: { type: 'base64', data: 'QUJD', mediaType: 'application/pdf' } },
        filename: 'a b.pdf',
      },
    ]);

    expect(typedPrompts([typed('msg_1', 'first question'), answer, message])).toEqual([
      {
        messageID: 'msg_3',
        blocks: [
          // Text the user typed is never altered, even if it looks like a tag.
          { type: 'text', text: '§3§ look at this' },
          { type: 'image', data: 'AQID', mimeType: 'image/png' },
          {
            type: 'resource',
            resource: { uri: 'attachment://a%20b.pdf', mimeType: 'application/pdf', blob: 'QUJD' },
          },
        ],
      },
    ]);
  });

  test('takes every prompt submitted since the last turn, oldest first', () => {
    const prompts = typedPrompts([answer, typed('msg_2', 'one'), typed('msg_3', 'two')]);
    expect(prompts.map((prompt) => prompt.messageID)).toEqual(['msg_2', 'msg_3']);
  });

  test('leaves out messages nobody submitted, wherever they sit', () => {
    const reminder = added('msg_r', '<system-reminder>call ctx_reduce</system-reminder>');
    const notice = added('msg_n', '<background-result kind="subagent">done</background-result>');

    expect(typedPrompts([answer, reminder])).toEqual([]);
    expect(
      typedPrompts([answer, reminder, typed('msg_2', 'hi'), notice]).map(
        (prompt) => prompt.messageID,
      ),
    ).toEqual(['msg_2']);
    // A mark on a message before the last answer does not carry over.
    expect(typedPrompts([typed('msg_1', 'hi'), answer, notice])).toEqual([]);
  });

  test('has nothing for a request that continues after an assistant message', () => {
    expect(typedPrompts([typed('msg_1', 'hi'), answer])).toEqual([]);
    expect(typedPrompts([])).toEqual([]);
    expect(
      typedPrompts([{ id: 'msg_1', role: 'user', content: [], metadata: { [PROMPT_MARK]: true } }]),
    ).toEqual([]);
  });
});

describe('shellCommands', () => {
  test('takes a line apart at its separators, outside quotes', () => {
    expect(shellCommands('ls -la')).toEqual(['ls -la']);
    expect(shellCommands('cd /tmp && rm -rf x; ls | wc -l || echo "a && b"\ngit status &')).toEqual(
      ['cd /tmp', 'rm -rf x', 'ls', 'wc -l', 'echo "a && b"', 'git status'],
    );
    expect(shellCommands("echo 'x; y' 2>&1 >/dev/null")).toEqual(["echo 'x; y' 2>&1 >/dev/null"]);
    expect(shellCommands('grep a\\;b file')).toEqual(['grep a\\;b file']);
  });

  test('gives up on lines it cannot take apart safely', () => {
    for (const line of [
      'echo $(rm -rf x)',
      'echo "`rm -rf x`"',
      'echo "$(rm -rf x)"',
      '(cd /tmp && rm -rf x)',
      'cat <<EOF',
      'for f in *; do rm -rf $f; done',
      'if true; then sudo x; fi',
      '{ sudo x; }',
      'eval "sudo x"',
      'X=1 source ./env.sh',
      'echo "unterminated',
      '',
    ]) {
      expect(shellCommands(line)).toBeUndefined();
    }
  });
});

describe('permissionChecks', () => {
  const command = (line: unknown) =>
    permissionChecks(
      {
        toolCallId: '1',
        kind: 'execute',
        name: 'run_command',
        title: 'Run',
        rawInput: { CommandLine: line },
      },
      '/work',
    );
  const unmatched = (name: string, label: string) => [
    { action: 'agy', resources: [`${name}: ${label}`] },
  ];

  test('a plain command is a shell action that can be remembered', () => {
    expect(command('ls -la')).toEqual([
      { action: 'shell', resources: ['ls -la'], save: ['ls -la'] },
    ]);
  });

  test('every command of a chain is checked, so anchored rules apply', () => {
    expect(command('cd /tmp && rm -rf node_modules')).toEqual([
      { action: 'shell', resources: ['cd /tmp', 'rm -rf node_modules'] },
    ]);
    expect(command('git status && sudo rm -rf ~/Projects')).toEqual([
      { action: 'shell', resources: ['git status', 'sudo rm -rf ~/Projects'] },
    ]);
  });

  test('a command behind variable assignments is also checked without them', () => {
    expect(command('FOO=1 BAR="x y" sudo ls')).toEqual([
      {
        action: 'shell',
        resources: ['FOO=1 BAR="x y" sudo ls', 'sudo ls'],
        save: ['FOO=1 BAR="x y" sudo ls'],
      },
    ]);
  });

  test('a pattern is never remembered', () => {
    expect(command('find . -name "*.ts"')).toEqual([
      { action: 'shell', resources: ['find . -name "*.ts"'] },
    ]);
  });

  test('a command line that cannot be taken apart is never matched by shell rules', () => {
    expect(command('echo $(sudo ls)')).toEqual(unmatched('run_command', 'Run'));
    expect(command(undefined)).toEqual(unmatched('run_command', 'Run'));
  });

  test('an edit inside the directory is an edit action on its relative paths', () => {
    expect(
      permissionChecks(
        {
          toolCallId: '1',
          kind: 'edit',
          locations: [{ path: '/work/src/a.ts' }],
          content: [
            { type: 'diff', path: '/work/src/a.ts' },
            { type: 'diff', path: 'b.ts' },
          ],
        },
        '/work',
      ),
    ).toEqual([{ action: 'edit', resources: ['src/a.ts', 'b.ts'], save: ['src/a.ts', 'b.ts'] }]);
  });

  test('a path outside the directory is checked as an external directory first', () => {
    expect(
      permissionChecks(
        {
          toolCallId: '1',
          kind: 'read',
          locations: [{ path: '/home/me/.zshrc' }, { path: '/work/../workspace/x' }],
        },
        '/work',
      ),
    ).toEqual([
      { action: 'external_directory', resources: ['/home/me/*', '/workspace/*'] },
      {
        action: 'read',
        resources: ['/home/me/.zshrc', '/workspace/x'],
        save: ['/home/me/.zshrc', '/workspace/x'],
      },
    ]);
  });

  test('a request that does not say what it touches is never matched by other rules', () => {
    expect(
      permissionChecks(
        { toolCallId: '1', kind: 'edit', name: 'write_file', title: 'File x' },
        '/work',
      ),
    ).toEqual(unmatched('write_file', 'File x'));
    expect(permissionChecks({ toolCallId: '1', kind: 'read', name: 'view_file' }, '/work')).toEqual(
      unmatched('view_file', 'view_file'),
    );
    expect(
      permissionChecks(
        { toolCallId: '1', kind: 'fetch', name: 'read_url', title: 'example.com' },
        '/work',
      ),
    ).toEqual(unmatched('read_url', 'example.com'));
    expect(permissionChecks({ toolCallId: '1', name: 'browser' }, '/work')).toEqual(
      unmatched('browser', 'browser'),
    );
  });
});

test('permissionOutcome picks the one-time option, or cancels without one', () => {
  const options = [
    { optionId: 'allow', kind: 'allow_once' },
    { optionId: 'deny', kind: 'reject_once' },
  ];
  expect(permissionOutcome(options, true)).toEqual({ outcome: 'selected', optionId: 'allow' });
  expect(permissionOutcome(options, false)).toEqual({ outcome: 'selected', optionId: 'deny' });
  expect(permissionOutcome([], true)).toEqual({ outcome: 'cancelled' });
});

describe('TurnStream', () => {
  function collect() {
    const parts: LanguageModelV3StreamPart[] = [];
    return { parts, stream: new TurnStream((part) => parts.push(part)) };
  }

  test('maps thoughts, a tool call and text to stream parts', () => {
    const { parts, stream } = collect();
    stream.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } });
    const tool = {
      toolCallId: 'call_1',
      name: 'run_command',
      kind: 'execute',
      title: 'ls',
      rawInput: { CommandLine: 'ls' },
    };
    stream.update({ sessionUpdate: 'tool_call', ...tool, status: 'in_progress' });
    stream.update({ sessionUpdate: 'tool_call_update', ...tool, status: 'pending' });
    stream.update({
      sessionUpdate: 'tool_call_update',
      ...tool,
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }],
    });
    stream.update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'One ' },
    });
    stream.update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'file.' },
    });
    stream.update({ sessionUpdate: 'usage_update', used: 1200, size: 1_000_000 });
    stream.finish({
      stopReason: 'end_turn',
      usage: { inputTokens: 5000, outputTokens: 30, thoughtTokens: 10 },
    });

    const input = '{"CommandLine":"ls"}';
    expect(parts).toEqual([
      { type: 'reasoning-start', id: 'reasoning-1' },
      { type: 'reasoning-delta', id: 'reasoning-1', delta: 'hm' },
      { type: 'reasoning-end', id: 'reasoning-1' },
      {
        type: 'tool-input-start',
        id: 'call_1',
        toolName: 'run_command',
        providerExecuted: true,
        dynamic: true,
        title: 'ls',
      },
      { type: 'tool-input-delta', id: 'call_1', delta: input },
      { type: 'tool-input-end', id: 'call_1' },
      {
        type: 'tool-call',
        toolCallId: 'call_1',
        toolName: 'run_command',
        input,
        providerExecuted: true,
        dynamic: true,
      },
      {
        type: 'tool-result',
        toolCallId: 'call_1',
        toolName: 'run_command',
        result: 'a.txt',
        isError: false,
        dynamic: true,
      },
      { type: 'text-start', id: 'text-2' },
      { type: 'text-delta', id: 'text-2', delta: 'One ' },
      { type: 'text-delta', id: 'text-2', delta: 'file.' },
      { type: 'text-end', id: 'text-2' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'end_turn' },
        usage: {
          inputTokens: { total: 1200, noCache: 1200, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 30, text: 20, reasoning: 10 },
          raw: { inputTokens: 5000, outputTokens: 30, thoughtTokens: 10 },
        },
      },
    ]);
  });

  test('waits for the input of a call that is first mentioned without it', () => {
    const { parts, stream } = collect();
    stream.tool({ toolCallId: 'call_1', name: 'write_file', status: 'pending' });
    expect(parts.map((part) => part.type)).toEqual(['tool-input-start']);

    const known = stream.tool({ toolCallId: 'call_1', rawInput: { Path: '/work/a.ts' } });

    expect(known).toMatchObject({ name: 'write_file', rawInput: { Path: '/work/a.ts' } });
    expect(parts.at(-1)).toMatchObject({ type: 'tool-call', input: '{"Path":"/work/a.ts"}' });
  });

  test('settle closes open text and fails open tool calls, once', () => {
    const { parts, stream } = collect();
    stream.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'On' } });
    stream.tool({ toolCallId: 'call_1', name: 'write_file', status: 'pending' });
    stream.settle('failed');
    stream.settle('failed');

    expect(parts.map((part) => part.type)).toEqual([
      'text-start',
      'text-delta',
      'text-end',
      'tool-input-start',
      'tool-input-delta',
      'tool-input-end',
      'tool-call',
      'tool-result',
    ]);
    expect(parts.at(-1)).toMatchObject({ result: 'Not finished (failed)', isError: true });
  });

  test('a cancelled turn ends with its open tool calls failed', () => {
    const { parts, stream } = collect();
    stream.tool({ toolCallId: 'call_1', name: 'write_file', rawInput: {}, status: 'pending' });
    stream.finish({ stopReason: 'cancelled' });

    expect(parts.slice(-2)).toEqual([
      expect.objectContaining({ result: 'Not finished (cancelled)', isError: true }),
      expect.objectContaining({
        type: 'finish',
        finishReason: { unified: 'other', raw: 'cancelled' },
      }),
    ]);
  });

  test('only a finished turn is a stop; a full context is not a request to continue', () => {
    const reason = (stopReason: string) => {
      const { parts, stream } = collect();
      stream.finish({ stopReason });
      return (parts.at(-1) as { finishReason?: unknown }).finishReason;
    };
    expect(reason('end_turn')).toEqual({ unified: 'stop', raw: 'end_turn' });
    expect(reason('refusal')).toEqual({ unified: 'content-filter', raw: 'refusal' });
    expect(reason('max_tokens')).toEqual({ unified: 'other', raw: 'max_tokens' });
  });

  test('reports a failed tool and an edit by its path', () => {
    const { parts, stream } = collect();
    stream.tool({
      toolCallId: 'a',
      name: 'write_file',
      status: 'completed',
      content: [{ type: 'diff', path: '/work/a.ts' }],
    });
    stream.tool({ toolCallId: 'b', name: 'run_command', status: 'failed' });

    const results = parts.filter((part) => part.type === 'tool-result');
    expect(results).toEqual([
      expect.objectContaining({ result: 'Edited /work/a.ts', isError: false }),
      expect.objectContaining({ result: 'Failed', isError: true }),
    ]);
  });

  test("shows agy's plan with its thinking, once per change", () => {
    const { parts, stream } = collect();
    const plan = {
      sessionUpdate: 'plan',
      entries: [
        { content: 'Read the code', status: 'completed' },
        { content: 'Write the fix', status: 'pending' },
      ],
    };
    stream.update(plan);
    stream.update(plan);

    expect(parts).toEqual([
      { type: 'reasoning-start', id: 'reasoning-1' },
      {
        type: 'reasoning-delta',
        id: 'reasoning-1',
        delta: 'Plan:\n- [x] Read the code\n- [ ] Write the fix',
      },
      { type: 'reasoning-end', id: 'reasoning-1' },
    ]);
  });
});
