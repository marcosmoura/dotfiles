import { afterEach, beforeEach } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { BRANCH, slug } from './config';

/** Test-only helpers. Nothing in the runtime imports this file. */

const VARS = [
  'HOME',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'DREAM_MIN_HOURS',
  'DREAM_MIN_SESSIONS',
  'DREAM_MEMORY_DIR',
  'DREAM_RUNNING',
  'DREAM_CLAUDE_MODEL',
  'DREAM_CLAUDE_EFFORT',
];

export type Sandbox = {
  root: string;
  home: string;
  cwd: string;
  /** Where Claude Code keeps the project's transcripts. */
  projectDir: (cwd?: string) => string;
  /** A transcript whose first user message is `first`. */
  addSession: (id: string, first: string, mtimeMs?: number) => string;
};

/** A fresh fake HOME, isolated git config and default settings for every test of the file. */
export function useSandbox(): Sandbox {
  const box = {} as Sandbox;
  let saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    saved = Object.fromEntries(VARS.map((name) => [name, process.env[name]]));

    for (const name of VARS) {
      delete process.env[name];
    }

    box.root = realpathSync(mkdtempSync(join(tmpdir(), 'dream-test-')));
    box.home = join(box.root, 'home');
    box.cwd = '/work/proj';
    mkdirSync(box.home);
    writeFileSync(join(box.root, 'gitconfig'), '');
    process.env.HOME = box.home;
    process.env.GIT_CONFIG_GLOBAL = join(box.root, 'gitconfig');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    box.projectDir = (cwd = box.cwd) => join(box.home, '.claude', 'projects', slug(cwd));
    box.addSession = (id, first, mtimeMs) =>
      writeJsonl(
        join(box.projectDir(), `${id}.jsonl`),
        [userTurn(first), assistantTurn(`reply to ${first}`)],
        mtimeMs,
      );
  });

  afterEach(() => {
    rmSync(box.root, { recursive: true, force: true });

    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  return box;
}

export function writeJsonl(path: string, records: unknown[], mtimeMs?: number): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    records
      .map((record) => (typeof record === 'string' ? record : JSON.stringify(record)))
      .join('\n') + '\n',
  );

  if (mtimeMs !== undefined) {
    setMtime(path, mtimeMs);
  }

  return path;
}

export function setMtime(path: string, ms: number): void {
  utimesSync(path, ms / 1000, ms / 1000);
}

export function userTurn(text: string): unknown {
  return { type: 'user', message: { content: text } };
}

export function assistantTurn(text: string): unknown {
  return { type: 'assistant', message: { content: [{ type: 'text', text }] } };
}

/** Runs git with the test's own identity; throws on failure. */
export function gitIn(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    ['git', '-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    {
      env: process.env,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );

  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')}: ${result.stderr.toString()}`);
  }

  return result.stdout.toString().trim();
}

/** A memory folder with a committed index and a dream branch, as a parked dream leaves it. */
export function pendingRepo(memory: string): string {
  mkdirSync(memory, { recursive: true });
  gitIn(memory, 'init', '-q');
  writeFileSync(join(memory, 'MEMORY.md'), '# Memory index\n');
  gitIn(memory, 'add', '-A');
  gitIn(memory, 'commit', '-q', '-m', 'init');
  gitIn(memory, 'branch', BRANCH);

  return memory;
}

/** The pid of a process that has exited, as a killed run leaves in its lock. */
export function deadPid(): number {
  const child = Bun.spawnSync(['true'], { env: process.env });

  return child.pid;
}
