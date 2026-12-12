// Times on the session transcript: when each user message was sent, on a line above it, and when
// each answer finished, at the end of its footer (`Build · Opus 5.5 · 12s · 10:42 AM`).
//
// OpenCode has no plugin slot inside the transcript, so this works on the host's render tree,
// which is not public API (checked against OpenCode 2.5.0, packages/tui/src/routes/session):
// - every transcript row is a box; the first row of a message has the message's ID as its `id`,
//   and other part rows have `session-part:<messageID>:<partID>`;
// - a user message's row holds the message box, so a line put first in the row sits above it;
// - an answer's footer is a later row of the same message whose text starts with the agent's name
//   in title case, then ` · `.
// The plugin only ever adds its own nodes, marked so they can be found again, and adds them anew
// whenever the host remounts a row. The host draws with its own copy of OpenTUI, not this package's,
// so nodes are recognised by their methods and new ones are made with the host's own classes, taken
// from nodes already in its tree.
import type { RenderContext, RGBA } from '@opentui/core';

/** The fields of a session message this reads. */
export interface StampMessage {
  id: string;
  type: string;
  agent?: string;
  time: { created: number; completed?: number };
}

/** What this uses of an OpenTUI renderable. */
interface Node {
  id?: string;
  getChildren(): Node[];
  add(child: unknown, index?: number): number;
  remove(child: unknown): void;
  destroyRecursively?(): void;
}

/** What this uses of an OpenTUI text renderable. */
interface Text extends Node {
  getTextChildren(): unknown[];
}

/** What this uses of an OpenTUI text node (a styled run inside a text). */
interface TextNode {
  children: unknown[];
  add(child: unknown): number;
}

type TextCtor = new (ctx: RenderContext, options: Record<string, unknown>) => Text;
/**
 * OpenTUI's text node takes its options alone; the span OpenCode's Solid renderer draws with takes
 * the render context first.
 */
type TextNodeCtor = new (...args: unknown[]) => TextNode;

const isText = (node: unknown): node is Text =>
  typeof (node as Text | null)?.getTextChildren === 'function';
const isTextNode = (node: unknown): node is TextNode =>
  typeof node === 'object' &&
  node !== null &&
  Array.isArray((node as TextNode).children) &&
  typeof (node as TextNode).add === 'function';

const MARK = Symbol.for('dotfiles.extras.timestamp');
type Marked = { [MARK]?: string };

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/** `10:42 AM` today, `Dec 11, 10:42 AM` on another day, in the system's locale. */
export function formatStamp(ms: number, now: number): string {
  const date = new Date(ms);
  const time = date.toLocaleTimeString(undefined, { timeStyle: 'short' });
  if (sameDay(date, new Date(now))) {
    return time;
  }
  const day = date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }),
  });
  return `${day}, ${time}`;
}

/** As OpenCode titles an agent's name in the footer. */
const titlecase = (s: string) => s.replace(/\b\w/g, (c) => c.toUpperCase());

const children = (node: Node): Node[] => {
  try {
    return node.getChildren();
  } catch {
    return [];
  }
};

/**
 * Every node under `root` with its parent, siblings in drawing order, and the first child of each
 * node that has one.
 */
function walk(root: Node): { parents: Map<Node, Node>; firsts: Map<Node, Node> } {
  const parents = new Map<Node, Node>();
  const firsts = new Map<Node, Node>();
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const all = children(node);
    if (all[0]) {
      firsts.set(node, all[0]);
    }
    const kids = all.filter((child) => !parents.has(child));
    for (const child of kids) {
      parents.set(child, node);
    }
    stack.push(...kids.reverse());
  }
  return { parents, firsts };
}

/** The text a text renderable holds, read from its nodes (its buffer only fills on drawing). */
function plainText(text: Text): string {
  const read = (items: readonly unknown[]): string =>
    items
      .map((item) =>
        typeof item === 'string' ? item : isTextNode(item) ? read(item.children) : '',
      )
      .join('');
  return read(text.getTextChildren());
}

/** The first text under `node`, in drawing order, that `match` accepts. */
function findText(node: Node, match: (text: Text) => boolean): Text | undefined {
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (isText(current) && (current as Marked)[MARK] === undefined && match(current)) {
      return current;
    }
    stack.push(...children(current).reverse());
  }
  return undefined;
}

export interface StampOptions {
  ctx: RenderContext;
  now: number;
  fg: RGBA | string;
}

/**
 * Puts the times on the rows of `messages` mounted under `root`, and brings stale ones up to date.
 * Returns whether anything changed, so the caller knows to draw again.
 */
export function stampTranscript(
  root: Node,
  messages: readonly StampMessage[],
  options: StampOptions,
): boolean {
  const { parents, firsts } = walk(root);
  const rows = new Map<string, Node[]>();
  const boundaries = new Set(messages.map((m) => m.id));
  const users = new Set(messages.filter((m) => m.type === 'user').map((m) => m.id));
  // Not every node has an id: a text node, or one the host made without.
  const ownerOf = (id: unknown) =>
    typeof id !== 'string'
      ? undefined
      : boundaries.has(id)
        ? id
        : id.startsWith('session-part:')
          ? id.split(':')[1]
          : undefined;
  // A parent's children and where each sits among them, read once per call.
  const siblingsOf = new Map<Node, { list: Node[]; index: Map<Node, number> }>();
  const rowsOf = (parent: Node) => {
    let entry = siblingsOf.get(parent);
    if (!entry) {
      const list = children(parent);
      entry = { list, index: new Map(list.map((node, index) => [node, index])) };
      siblingsOf.set(parent, entry);
    }
    return entry;
  };

  let changed = false;
  for (const node of parents.keys()) {
    const owner = ownerOf(node.id);
    if (owner !== undefined) {
      const list = rows.get(owner);
      if (list) {
        list.push(node);
      } else {
        rows.set(owner, [node]);
      }
    }
    // The host reuses a row's box when its id changes (a user message whose text went blank has
    // none): a line left there belongs to no message any more.
    const first = firsts.get(node);
    if (first && (first as Marked)[MARK] !== undefined && !users.has(node.id as string)) {
      removeLine(node, first);
      changed = true;
    }
  }

  for (const message of messages) {
    const own = rows.get(message.id) ?? [];
    if (message.type === 'user') {
      const row = own.find((node) => node.id === message.id);
      if (row) {
        changed =
          stampAbove(row, formatStamp(message.time.created, options.now), options) || changed;
      }
    } else if (
      message.type === 'assistant' &&
      message.time.completed !== undefined &&
      message.agent
    ) {
      const footer = footerText(own, parents, message.agent, ownerOf, rowsOf);
      if (footer) {
        changed =
          stampAfter(footer, ` · ${formatStamp(message.time.completed, options.now)}`, options) ||
          changed;
      }
    }
  }
  return changed;
}

/** The footer of an answer: the text that starts with its agent, in a row after its last part. */
function footerText(
  own: Node[],
  parents: Map<Node, Node>,
  agent: string,
  ownerOf: (id: unknown) => string | undefined,
  rowsOf: (parent: Node) => { list: Node[]; index: Map<Node, number> },
): Text | undefined {
  const last = own.at(-1);
  const parent = last ? parents.get(last) : undefined;
  if (!last || !parent) {
    return undefined;
  }
  const name = titlecase(agent);
  const isFooter = (text: Text) => {
    const plain = plainText(text);
    return plain === name || plain.startsWith(`${name} · `);
  };
  const siblings = rowsOf(parent);
  const owner = ownerOf(last.id);
  // The footer is the message's first row when it has no parts, else a row after the last one.
  const from = siblings.index.get(last) ?? siblings.list.length;
  for (let index = from; index < siblings.list.length; index += 1) {
    const row = siblings.list[index]!;
    const rowOwner = ownerOf(row.id);
    if (row !== last && rowOwner !== undefined && rowOwner !== owner) {
      return undefined;
    }
    const text = findText(row, isFooter);
    if (text) {
      return text;
    }
  }
  return undefined;
}

/** A line of its own, first in `row`, made with the class of the row's own text. */
function stampAbove(row: Node, label: string, options: StampOptions): boolean {
  const existing = children(row).find((node) => (node as Marked)[MARK] !== undefined);
  if (existing && (existing as Marked)[MARK] === label && children(row)[0] === existing) {
    return false;
  }
  const sample = findText(row, () => true);
  if (!sample) {
    return false;
  }
  if (existing) {
    removeLine(row, existing);
  }
  const Ctor = sample.constructor as TextCtor;
  const line = new Ctor(options.ctx, {
    content: label,
    fg: options.fg,
    wrapMode: 'none',
    flexShrink: 0,
  });
  (line as Marked)[MARK] = label;
  row.add(line, 0);
  return true;
}

/** A run at the end of `text`, made with the class of the text's own runs. */
function stampAfter(text: Text, label: string, options: StampOptions): boolean {
  const runs = text.getTextChildren();
  const existing = runs.find((node) => (node as Marked | null)?.[MARK] !== undefined);
  // The host adds a footer's later runs (the duration, `interrupted`) at its end as they turn on,
  // so the time has to be the last run, not only there.
  if (existing && (existing as Marked)[MARK] === label && runs.at(-1) === existing) {
    return false;
  }
  const sample = runs.find((node) => isTextNode(node) && node !== existing);
  if (!sample) {
    return false;
  }
  if (existing) {
    text.remove(existing);
  }
  const Ctor = (sample as object).constructor as TextNodeCtor;
  const style = { fg: options.fg };
  const run = Ctor.length >= 2 ? new Ctor(options.ctx, style) : new Ctor(style);
  run.add(label);
  (run as Marked)[MARK] = label;
  text.add(run);
  return true;
}

function removeLine(row: Node, line: Node) {
  row.remove(line);
  line.destroyRecursively?.();
}

/** Takes every time this added under `root` away again. Returns whether there was any. */
export function unstampTranscript(root: Node): boolean {
  let changed = false;
  for (const [node, parent] of walk(root).parents) {
    if ((node as Marked)[MARK] !== undefined) {
      removeLine(parent, node);
      changed = true;
    } else if (isText(node)) {
      for (const run of node.getTextChildren()) {
        if ((run as Marked | null)?.[MARK] !== undefined) {
          node.remove(run);
          changed = true;
        }
      }
    }
  }
  return changed;
}
