// Pure helpers for the subagent timeline: status, formatting and the lanes' geometry.

export type Status = 'running' | 'done' | 'failed' | 'stopped';

export interface Lane {
  before: number;
  bar: number;
  after: number;
}

interface Span {
  start: number;
  end: number | null;
}

interface SessionLike {
  outcome?: 'succeeded' | 'failed' | 'interrupted';
  time: { created: number; updated: number; busy?: number; idle?: number };
}

interface TokensLike {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

/**
 * A subagent runs while the TUI saw it start, or while its session went busy after it last went
 * idle (a run already under way when the TUI opened). An interrupted one is stopped, not an error:
 * OpenCode shutting down interrupts every run, and the outcome does not say why.
 */
export const statusOf = (session: SessionLike, running: boolean): Status => {
  const { busy, idle } = session.time;
  if (running || (busy !== undefined && busy > (idle ?? 0))) {
    return 'running';
  }
  if (session.outcome === 'failed') {
    return 'failed';
  }
  if (session.outcome === 'interrupted') {
    return 'stopped';
  }
  if (session.outcome === 'succeeded' || idle !== undefined) {
    return 'done';
  }
  return 'running';
};

/** When a subagent stopped, or null while it runs. */
export const endOf = (session: SessionLike, status: Status): number | null =>
  status === 'running' ? null : (session.time.idle ?? session.time.updated);

/**
 * Rows in tree order (see treeOrder) split for listing. A group is one subagent the root spawned
 * with the ones it spawned after it. Groups with a running member come first, by when their first
 * row started; the rest follow newest first.
 */
export const arrange = <T extends { depth: number; status: Status; start: number }>(
  rows: readonly T[],
) => {
  const groups: T[][] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (row.depth === 0 || !last) {
      groups.push([row]);
    } else {
      last.push(row);
    }
  }
  const runs = (group: T[]) => group.some((row) => row.status === 'running');
  return {
    running: groups.filter(runs).sort((a, b) => a[0]!.start - b[0]!.start),
    rest: groups.filter((group) => !runs(group)).reverse(),
  };
};

/** Where a timeline at rest ends: the latest end, or the latest start of one that has none. */
export const axisEnd = (list: readonly Span[]) => Math.max(0, ...list.map((a) => a.end ?? a.start));

interface Node {
  id: string;
  parentID?: string;
  time: { created: number };
}

/**
 * Subagents in spawn order, each followed by the ones it spawned, with how deep it is: 0 for one
 * the root spawned. One whose parent is not in the list counts as the root's.
 */
export const treeOrder = <T extends Node>(sessions: readonly T[], rootID: string) => {
  const ids = new Set(sessions.map((s) => s.id));
  const byParent = new Map<string, T[]>();
  for (const s of sessions) {
    const parent = s.parentID !== undefined && ids.has(s.parentID) ? s.parentID : rootID;
    byParent.set(parent, [...(byParent.get(parent) ?? []), s]);
  }
  const out: { session: T; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (parent: string, depth: number) => {
    const kids = [...(byParent.get(parent) ?? [])].sort((a, b) => a.time.created - b.time.created);
    for (const s of kids) {
      if (seen.has(s.id)) {
        continue;
      }
      seen.add(s.id);
      out.push({ session: s, depth });
      walk(s.id, depth + 1);
    }
  };
  walk(rootID, 0);
  return out;
};

/** `0:22`, `12:05`, `1:02:03`. */
export const fmtClock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60));
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${mm.padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
};

/** `950`, `82K`, `1.0M`. */
export const fmtTokens = (n: number) =>
  n < 1000
    ? String(n)
    : n < 999_500
      ? `${Math.round(n / 1000)}K`
      : `${(n / 1_000_000).toFixed(1)}M`;

/** The terminal cells a string takes: a wide character such as an emoji takes two. */
export const cells = (s: string) => Bun.stringWidth(s);

/** Cuts a string to `max` cells, ending it with an ellipsis when cut. */
export const shorten = (s: string, max: number) => {
  if (max <= 0) {
    return '';
  }
  if (cells(s) <= max) {
    return s;
  }
  let out = '';
  for (const ch of s) {
    if (cells(out + ch) > max - 1) {
      break;
    }
    out += ch;
  }
  return `${out}…`;
};

/** `claude-haiku-5-5` reads `Haiku 5.5`; a display name drops its `Claude ` prefix. */
export const prettyModel = (id: string, name?: string) => {
  if (name) {
    return name.replace(/^Claude /, '');
  }
  const parts = id
    .replace(/^claude-/, '')
    .replace(/-\d{8}$/, '')
    .split('-')
    .filter(Boolean);
  const words = parts
    .filter((p) => !/^\d+$/.test(p))
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1));
  const version = parts.filter((p) => /^\d+$/.test(p)).join('.');
  return [...words, version].filter(Boolean).join(' ');
};

/** How full the context was at the last response that reported its tokens. */
export const contextOf = (
  messages: readonly { type: string; tokens?: TokensLike }[],
): number | null => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const t = messages[i]?.tokens;
    if (messages[i]?.type === 'assistant' && t) {
      return t.input + t.output + t.reasoning + t.cache.read + t.cache.write;
    }
  }
  return null;
};

/** Each span on one time axis from the first start to `now`, `width` cells wide; a bar is at least one cell. */
export const lanes = (list: readonly Span[], now: number, width: number): Lane[] => {
  if (width <= 0) {
    return list.map(() => ({ before: 0, bar: 0, after: 0 }));
  }
  const start = Math.min(now, ...list.map((a) => a.start));
  const end = Math.max(now, ...list.map((a) => a.end ?? now));
  const span = Math.max(1, end - start);
  return list.map((a) => {
    const from = Math.min(width - 1, Math.max(0, Math.floor(((a.start - start) / span) * width)));
    const to = Math.min(
      width,
      Math.max(from + 1, Math.ceil((((a.end ?? now) - start) / span) * width)),
    );
    return { before: from, bar: to - from, after: width - to };
  });
};
