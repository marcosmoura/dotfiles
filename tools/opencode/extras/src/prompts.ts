// The prompts of a session for the sidebar's rail: which ones there are, which one is being read,
// and how to bring one into view.
//
// Like the message times, this reads OpenCode's private render tree (checked against OpenCode
// 2.5.0): the transcript is a scroll box whose rows are boxes, the first row of a message having
// the message's ID as its `id` and its other part rows `session-part:<messageID>:<partID>`. Nodes
// are recognised by their methods, as the host draws with its own copy of OpenTUI.

/** The fields of a session message this reads. */
export interface PromptMessage {
  id: string;
  type: string;
  text?: string;
}

export interface Prompt {
  id: string;
  text: string;
}

/** What this uses of an OpenTUI renderable. */
export interface Node {
  id?: string;
  y: number;
  height: number;
  parent?: Node | null;
  isDestroyed?: boolean;
  getChildren(): Node[];
}

/** What this uses of an OpenTUI scroll box. */
export interface Scroll extends Node {
  scrollTop: number;
  viewport: { y: number; height: number };
  scrollHeight?: number;
  stickyScroll?: boolean;
  scrollTo(position: number): void;
  scrollChildIntoView?(child: Node, options?: { align?: 'start' | 'end' | 'nearest' }): void;
}

/**
 * Messages oldest first. OpenCode hands a session's messages over newest first, a page at a time;
 * their IDs grow with time, so sorting by ID puts them in the order they were sent.
 */
export const chronological = <T extends { id: string }>(messages: readonly T[]): T[] =>
  [...messages].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** Whitespace runs as one space, the ends trimmed. */
export const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * The messages the transcript shows, oldest first, as OpenCode's transcript has them: a revert
 * (`/undo`) hides the messages from the one it went back to on, and a prompt queued for the end of
 * the running turn is listed with the queue, not in the transcript.
 */
export const shownMessages = <T extends { id: string }>(
  messages: readonly T[],
  revertID: string | undefined,
  pending: readonly PendingItem[] = [],
): T[] => {
  const queued = new Set(queuedIDs(pending));
  return chronological(messages).filter(
    (m) => (revertID === undefined || m.id < revertID) && !queued.has(m.id),
  );
};

/** The IDs of the prompts queued for the end of the running turn. */
const queuedIDs = (pending: readonly PendingItem[]) =>
  pending.filter((i) => i.type === 'user' && i.delivery === 'queue').map((i) => i.id);

/** A prompt sent while a turn runs, waiting for it: `queue` waits for the turn's end. */
export interface Queued {
  id: string;
  text: string;
  delivery: string;
}

/** The fields of a session's pending item this reads. */
export interface PendingItem {
  id: string;
  type: string;
  delivery?: string;
  payload?: { text?: string };
}

/**
 * The prompts waiting for the running turn, oldest first: every one queued for its end, and the
 * ones steering it that the transcript does not show yet.
 */
export const queuedOf = (pending: readonly PendingItem[], sent: readonly Prompt[]): Queued[] => {
  const ids = new Set(sent.map((p) => p.id));
  return chronological(pending).flatMap((item) => {
    const text = item.type === 'user' ? clean(item.payload?.text ?? '') : '';
    const delivery = item.delivery ?? 'queue';
    return text && (delivery === 'queue' || !ids.has(item.id))
      ? [{ id: item.id, text, delivery }]
      : [];
  });
};

/** The user's prompts with text, in the order they were sent. */
export const promptsOf = (messages: readonly PromptMessage[]): Prompt[] =>
  messages.flatMap((m) => {
    const text = m.type === 'user' ? clean(m.text ?? '') : '';
    return text ? [{ id: m.id, text }] : [];
  });

/** `[from, to)`: a window of `size` over `count` rows that keeps row `at` near its middle. */
export const windowOf = (count: number, at: number, size: number): [number, number] => {
  const from = Math.max(0, Math.min(count - size, at - Math.floor(size / 2)));
  return [from, Math.min(count, from + size)];
};

const children = (node: Node): Node[] => {
  try {
    return node.getChildren();
  } catch {
    return [];
  }
};

const isScroll = (node: Node | null | undefined): node is Scroll =>
  typeof (node as Scroll | null)?.scrollTo === 'function' &&
  typeof (node as Scroll).scrollTop === 'number' &&
  typeof (node as Scroll).viewport === 'object';

/** The message a row belongs to, from its id; undefined for anything else. */
const ownerOf = (id: unknown, messages: ReadonlySet<string>) =>
  typeof id !== 'string'
    ? undefined
    : messages.has(id)
      ? id
      : id.startsWith('session-part:')
        ? id.split(':')[1]
        : undefined;

export interface Transcript {
  scroll: Scroll;
  /** The rows mounted, each with the message it belongs to, in drawing order. */
  rows: { node: Node; owner: string }[];
  /**
   * Every row of the list the message rows sit in, in drawing order, with the message it belongs
   * to. Only a message's first row and its part rows have an id: a row without one (a group of
   * tool calls, a footer) belongs to the message of the row with one before it.
   */
  lines: { node: Node; owner: string | undefined }[];
}

/**
 * The transcript under `root`: the scroll box around the rows of `messages`, and those rows. Rows
 * are not searched past the first box that is one, so the walk stays near the top of the tree.
 */
export function transcriptOf(
  root: Node,
  messages: readonly PromptMessage[],
): Transcript | undefined {
  const ids = new Set(messages.map((m) => m.id));
  const rows: { node: Node; owner: string }[] = [];
  let scroll: Scroll | undefined;
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const owner = ownerOf(node.id, ids);
    if (owner !== undefined) {
      rows.push({ node, owner });
      if (!scroll) {
        for (let up = node.parent; up; up = up.parent) {
          if (isScroll(up)) {
            scroll = up;
            break;
          }
        }
      }
      continue;
    }
    stack.push(...children(node).reverse());
  }
  if (!scroll) {
    return undefined;
  }
  const inside = rows.filter((row) => contains(scroll!, row.node));
  const list = inside[0]?.node.parent;
  const lines: Transcript['lines'] = [];
  let owner: string | undefined;
  for (const node of list ? children(list) : []) {
    owner = ownerOf(node.id, ids) ?? owner;
    lines.push({ node, owner });
  }
  return { scroll, rows: inside, lines };
}

const contains = (ancestor: Node, node: Node) => {
  for (let up = node.parent; up; up = up.parent) {
    if (up === ancestor) {
      return true;
    }
  }
  return false;
};

/**
 * The prompt being read: the latest one whose own row has come into the top half of the view, or
 * anywhere into it once the view is at the bottom, since that is where the reader's eye goes.
 * Without one, the prompt whose turn holds the topmost row in view.
 */
export function readingOf(
  transcript: Transcript,
  messages: readonly PromptMessage[],
  prompts: readonly Prompt[],
): string | undefined {
  const base = turnAtTop(transcript, messages, prompts);
  if (base === undefined) {
    return undefined;
  }
  const { scroll } = transcript;
  const { viewport } = scroll;
  const atBottom =
    scroll.scrollHeight !== undefined &&
    scroll.scrollTop >= scroll.scrollHeight - viewport.height - 1;
  const reach = viewport.y + (atBottom ? viewport.height : Math.ceil(viewport.height / 2));
  const promptIDs = new Set(prompts.map((p) => p.id));
  let latest: Node | undefined;
  for (const { node, owner } of transcript.rows) {
    const ownRow = node.id === owner && promptIDs.has(owner);
    if (ownRow && node.y >= viewport.y && node.y < reach && (!latest || node.y > latest.y)) {
      latest = node;
    }
  }
  return latest?.id ?? base;
}

/**
 * The prompt whose turn holds the topmost row in view, or the first prompt when the rows in view
 * come before any.
 */
function turnAtTop(
  transcript: Transcript,
  messages: readonly PromptMessage[],
  prompts: readonly Prompt[],
): string | undefined {
  const { viewport } = transcript.scroll;
  const { lines } = transcript;
  let top = -1;
  lines.forEach(({ node }, index) => {
    const inView = node.y + node.height > viewport.y && node.y < viewport.y + viewport.height;
    if (inView && (top < 0 || node.y < lines[top]!.node.y)) {
      top = index;
    }
  });
  if (top < 0) {
    return undefined;
  }
  const promptIDs = new Set(prompts.map((p) => p.id));
  let owner = lines[top]!.owner;
  let before = false;
  if (owner === undefined) {
    // Rows above the first one with an id: the host mounted the tail of a turn whose first row is
    // not mounted. They belong to the turn before the next row with an id, or to its own turn when
    // that row is not a prompt.
    owner = lines.slice(top + 1).find((line) => line.owner !== undefined)?.owner;
    before = owner !== undefined && promptIDs.has(owner);
  }
  const at = owner === undefined ? -1 : messages.findIndex((m) => m.id === owner);
  for (let index = before ? at - 1 : at; index >= 0; index -= 1) {
    if (promptIDs.has(messages[index]!.id)) {
      return messages[index]!.id;
    }
  }
  return prompts[0]?.id;
}

/** Whether prompt `id`'s row is mounted and at the top of the view. */
export function isAtTop(transcript: Transcript, id: string): boolean {
  const row = transcript.rows.find((r) => r.node.id === id);
  return row !== undefined && Math.abs(row.node.y - transcript.scroll.viewport.y) <= 1;
}

/**
 * Which way prompt `id` is from the view: `up` or `down`, or undefined when it is not a message of
 * the transcript. The prompt being read is `up`: its turn holds the topmost row in view, so its own
 * row is at the top or above it.
 */
export function directionOf(
  transcript: Transcript,
  messages: readonly PromptMessage[],
  prompts: readonly Prompt[],
  id: string,
): 'up' | 'down' | undefined {
  const order = new Map(messages.map((m, index) => [m.id, index]));
  const target = order.get(id);
  if (target === undefined) {
    return undefined;
  }
  const reading = readingOf(transcript, messages, prompts);
  if (reading !== undefined) {
    const at = order.get(reading)!;
    return target > at ? 'down' : 'up';
  }
  const mounted = transcript.rows.map((r) => order.get(r.owner) ?? -1).filter((i) => i >= 0);
  return mounted.length === 0 ? undefined : target < Math.min(...mounted) ? 'up' : 'down';
}

/** Scrolls prompt `id`'s row to the top of the view, when it is mounted. */
export function scrollToTop(transcript: Transcript, id: string): boolean {
  const { scroll } = transcript;
  const row = transcript.rows.find((r) => r.node.id === id);
  if (!row) {
    return false;
  }
  if (typeof scroll.scrollChildIntoView === 'function') {
    scroll.scrollChildIntoView(row.node, { align: 'start' });
  } else {
    scroll.scrollTo(scroll.scrollTop + row.node.y - scroll.viewport.y);
  }
  return true;
}
