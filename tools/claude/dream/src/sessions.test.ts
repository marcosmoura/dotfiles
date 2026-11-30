import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { MARK } from './config';
import { exportDigests, listSessions, readTranscript, textOf } from './sessions';
import { assistantTurn, useSandbox, userTurn, writeJsonl } from './testing';

const box = useSandbox();

describe('textOf', () => {
  test('returns strings unchanged and joins the text of blocks', () => {
    expect(textOf('hello')).toBe('hello');
    expect(textOf([{ text: 'a' }, { type: 'image' }, 'raw', { text: '' }, { text: 'b' }])).toBe(
      'a\nb',
    );
    expect(textOf(null)).toBe('');
    expect(textOf([])).toBe('');
  });
});

describe('readTranscript', () => {
  test('yields user and assistant text and failed tool calls, skipping the rest', () => {
    const path = writeJsonl(join(box.root, 'c.jsonl'), [
      { type: 'summary', summary: 'ignored' },
      userTurn('plain question'),
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: 'hidden' },
            { type: 'text', text: 'answer' },
            { type: 'tool_use', name: 'Bash' },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'boom' }] },
            { type: 'tool_result', is_error: false, content: 'fine' },
            { type: 'text', text: 'follow up' },
          ],
        },
      },
      { type: 'user', isMeta: true, message: { content: 'injected skill body' } },
      { type: 'assistant', message: { content: null } },
      { type: 'user', message: { content: '   ' } },
      'not json',
      '',
    ]);

    expect([...readTranscript(path)]).toEqual([
      { role: 'user', text: 'plain question' },
      { role: 'assistant', text: 'answer' },
      { role: 'error', text: 'boom' },
      { role: 'user', text: 'follow up' },
    ]);
  });

  test('tolerates invalid UTF-8', () => {
    const path = join(box.root, 'b.jsonl');

    writeFileSync(path, Buffer.from('{"type":"user","message":{"content":"x\xff"}}\n', 'latin1'));
    expect([...readTranscript(path)][0]?.text.startsWith('x')).toBe(true);
  });
});

describe('listSessions', () => {
  test('keeps transcripts written after `since`, oldest first', () => {
    const now = Date.now();

    box.addSession('new', 'fresh', now - 10_000);
    box.addSession('newer', 'fresher', now - 5_000);
    box.addSession('old', 'stale', now - 1_000_000);
    writeFileSync(join(box.projectDir(), 'notes.txt'), 'ignored');
    mkdirSync(join(box.projectDir(), 'dir.jsonl'));

    const sessions = listSessions(box.cwd, now - 100_000);

    expect(sessions.map((s) => s.id)).toEqual(['new', 'newer']);
    expect([...sessions[0]!.entries()][0]).toEqual({ role: 'user', text: 'fresh' });
  });

  test('follows the transcript folder when given one', () => {
    writeJsonl(join(box.root, 'elsewhere', 's1.jsonl'), [userTurn('x')]);
    expect(
      listSessions('/unrelated', 0, join(box.root, 'elsewhere', 's1.jsonl')).map((s) => s.id),
    ).toEqual(['s1']);
  });

  test('a project without transcripts has no sessions', () => {
    expect(listSessions('/nowhere', 0)).toEqual([]);
  });

  test("drops the dreams' own headless runs", () => {
    box.addSession('dream', `  ${MARK} follow the instructions`);
    box.addSession('real', 'fix the bug');
    writeJsonl(join(box.projectDir(), 'lead.jsonl'), [
      userTurn(''),
      userTurn('   '),
      userTurn(`${MARK} later`),
    ]);
    writeJsonl(join(box.projectDir(), 'empty.jsonl'), [assistantTurn('only me')]);
    expect(
      listSessions(box.cwd, 0)
        .map((s) => s.id)
        .sort(),
    ).toEqual(['empty', 'real']);
  });
});

describe('exportDigests', () => {
  test('writes one capped digest per session and clears the old ones', () => {
    const out = join(box.root, 'out');
    const mtimeMs = new Date(2026, 10, 20, 12).getTime();

    mkdirSync(out);
    writeFileSync(join(out, 'stale.md'), 'old');
    writeFileSync(join(out, 'keep.txt'), 'not markdown');
    exportDigests(
      [
        {
          id: 'abcdefghijklmnop',
          mtimeMs,
          entries: () => [
            { role: 'user', text: 'u'.repeat(2000) },
            { role: 'assistant', text: 'a'.repeat(500) },
            { role: 'error', text: ` ${'e'.repeat(500)}` },
          ],
        },
      ],
      out,
    );

    expect(readdirSync(out).sort()).toEqual(['2026-11-20_abcdefghijkl.md', 'keep.txt']);
    expect(readFileSync(join(out, '2026-11-20_abcdefghijkl.md'), 'utf8')).toBe(
      [
        '# session abcdefghijklmnop (last active 2026-11-20)',
        `USER: ${'u'.repeat(1500)}`,
        `ASSISTANT: ${'a'.repeat(300)}`,
        `ERROR: ${'e'.repeat(400)}`,
      ].join('\n\n') + '\n',
    );
  });

  test('creates the output folder', () => {
    exportDigests([], join(box.root, 'a', 'b'));
    expect(existsSync(join(box.root, 'a', 'b'))).toBe(true);
  });
});
