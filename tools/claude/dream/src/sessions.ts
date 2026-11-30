import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { MARK, projectDir } from './config';

export type Role = 'user' | 'assistant' | 'error';

export type Entry = { role: Role; text: string };

export type Session = {
  id: string;
  mtimeMs: number;
  entries: () => Iterable<Entry>;
};

/** Characters kept per digest line: the user's words matter most, replies and errors less. */
const CAP: Record<Role, number> = { user: 1500, assistant: 300, error: 400 };

type Block = { type?: unknown; text?: unknown; is_error?: unknown; content?: unknown };

type Turn = { type?: unknown; isMeta?: unknown; message?: { content?: unknown } };

/** The text of a message's content: a plain string, or the text of its blocks, one per line. */
export function textOf(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }

  if (!Array.isArray(content)) {
    return '';
  }

  return blocks(content)
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n');
}

/** User and assistant text and failed tool calls of a Claude Code transcript, in order. */
export function* readTranscript(path: string): Generator<Entry> {
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const turn = parse(line);

    // Meta turns are what Claude Code injects (skill bodies, caveats), not what anyone said.
    if (!turn || turn.isMeta === true) {
      continue;
    }

    const content = turn.message?.content;

    if (turn.type === 'user') {
      const list = Array.isArray(content) ? blocks(content) : [];

      for (const block of list) {
        if (block.type === 'tool_result' && block.is_error === true) {
          yield* entry('error', textOf(block.content));
        }
      }

      const text =
        typeof content === 'string'
          ? content
          : textOf(list.filter((block) => block.type === 'text'));

      yield* entry('user', text);
    } else if (turn.type === 'assistant' && Array.isArray(content)) {
      yield* entry('assistant', textOf(blocks(content).filter((block) => block.type === 'text')));
    }
  }
}

/** The project's sessions last written after `since`, minus the dreams' own headless runs. */
export function listSessions(cwd: string, sinceMs: number, transcript?: string): Session[] {
  const dir = projectDir(cwd, transcript);
  let names: string[];

  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }

  const sessions: Session[] = [];

  for (const name of names) {
    if (!name.endsWith('.jsonl')) {
      continue;
    }

    const path = join(dir, name);
    const stat = statSync(path, { throwIfNoEntry: false });

    if (!stat?.isFile() || stat.mtimeMs <= sinceMs) {
      continue;
    }

    const session = {
      id: basename(name, '.jsonl'),
      mtimeMs: stat.mtimeMs,
      entries: () => readTranscript(path),
    };

    if (!isDreamRun(session)) {
      sessions.push(session);
    }
  }

  return sessions.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

/** Writes one capped digest per session into `dir`, replacing the digests of an earlier dream. */
export function exportDigests(sessions: Session[], dir: string): void {
  mkdirSync(dir, { recursive: true });

  for (const name of readdirSync(dir)) {
    if (name.endsWith('.md')) {
      rmSync(join(dir, name));
    }
  }

  for (const session of sessions) {
    const day = localDate(session.mtimeMs);
    const lines = [`# session ${session.id} (last active ${day})`];

    for (const { role, text } of session.entries()) {
      lines.push(`${role.toUpperCase()}: ${text.trim().slice(0, CAP[role])}`);
    }

    writeFileSync(join(dir, `${day}_${session.id.slice(0, 12)}.md`), `${lines.join('\n\n')}\n`);
  }
}

function isDreamRun(session: Session): boolean {
  for (const { role, text } of session.entries()) {
    if (role === 'user') {
      return text.trimStart().startsWith(MARK);
    }
  }

  return false;
}

function* entry(role: Role, text: string): Generator<Entry> {
  if (text.trim()) {
    yield { role, text };
  }
}

function blocks(list: unknown[]): Block[] {
  return list.filter((item): item is Block => typeof item === 'object' && item !== null);
}

function parse(line: string): Turn | null {
  try {
    const value: unknown = JSON.parse(line);

    return typeof value === 'object' && value !== null ? (value as Turn) : null;
  } catch {
    return null;
  }
}

function localDate(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
