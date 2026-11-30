import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const BRANCH = 'dream-pending';

/** The first words of a headless dream's prompt, so its own transcript is never dreamed about. */
export const MARK = '[dream-run]';

/** Longer than any dream: a lock older than this was left by a killed run or an abandoned /dream. */
export const LOCK_MS = 2 * 3_600_000;

/** A headless agent is stopped before its lock can go stale. */
export const AGENT_TIMEOUT_MS = LOCK_MS - 5 * 60_000;

/** How far back the first dream of a memory folder looks for sessions. */
export const FIRST_LOOKBACK_MS = 7 * 86_400_000;

export const ROOT = resolve(import.meta.dir, '..');
export const CLI = join(ROOT, 'src', 'cli.ts');
export const SKILL = join(ROOT, 'skills', 'dream', 'SKILL.md');

export type Settings = {
  minHours: number;
  minSessions: number;
  model: string;
  effort: string;
};

/** Read on every call, so a test (or a hook's env block) can change them at any time. */
export function settings(env = process.env): Settings {
  return {
    minHours: number(env.DREAM_MIN_HOURS, 24),
    minSessions: number(env.DREAM_MIN_SESSIONS, 3),
    model: env.DREAM_CLAUDE_MODEL || 'opus',
    effort: env.DREAM_CLAUDE_EFFORT || 'high',
  };
}

export function home(): string {
  return process.env.HOME || homedir();
}

/** Claude Code's name for a project folder: every character but letters and digits becomes `-`. */
export function slug(path: string): string {
  return path.replace(/[^A-Za-z0-9]/g, '-');
}

/** Where Claude Code keeps the transcripts of a project; the memory folder sits inside it. */
export function projectDir(cwd: string, transcript?: string): string {
  return transcript ? dirname(transcript) : join(home(), '.claude', 'projects', slug(cwd));
}

export function memoryDir(cwd: string, transcript?: string): string {
  const override = process.env.DREAM_MEMORY_DIR;

  if (override) {
    return override === '~' || override.startsWith('~/')
      ? join(home(), override.slice(1))
      : resolve(override);
  }

  return join(projectDir(cwd, transcript), 'memory');
}

/**
 * Scratch space for one memory folder: the worktree, the digests, the lock and the log. It lives
 * outside ~/.claude because agents treat files there as sensitive.
 */
export function cacheDir(memory: string): string {
  const id = createHash('sha1').update(memory).digest('hex').slice(0, 12);

  return join(home(), '.cache', 'dream', id);
}

/**
 * The command line that runs this CLI, for the instructions printed to an agent. Bun by its full
 * path: the agent's shell may not have it on PATH.
 */
export function command(...args: string[]): string {
  return [process.execPath, CLI, ...args].map(quote).join(' ');
}

export function quote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`;
}

function number(value: string | undefined, fallback: number): number {
  const parsed = Number(value);

  return value && Number.isFinite(parsed) ? parsed : fallback;
}
