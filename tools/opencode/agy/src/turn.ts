// Pure translation between OpenCode, ACP and the AI SDK stream OpenCode reads.
// Nothing here talks to a process, so it is all unit tested.
import { dirname, relative, resolve } from 'node:path';

import type { LanguageModelV3FinishReason, LanguageModelV3StreamPart } from '@ai-sdk/provider';

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } };

/** A message as OpenCode's `context` hook shows it. */
export interface HostMessage {
  id?: unknown;
  role?: unknown;
  content?: unknown;
  metadata?: Record<string, unknown>;
}

interface HostPart {
  type?: unknown;
  text?: unknown;
  filename?: unknown;
  media?: { source?: { type?: unknown; data?: unknown; mediaType?: unknown; url?: unknown } };
}

/** The prompt of one turn: a submitted message, ready for agy. */
export interface TypedPrompt {
  messageID: string;
  blocks: ContentBlock[];
}

/**
 * Message metadata key the plugin's `prompt` hook sets. Only prompts admitted
 * through OpenCode's prompt entry get it: what the user types, and the task an
 * agent gives a subagent. Messages that OpenCode or another plugin adds on its
 * own (reminders, background notices) do not.
 */
export const PROMPT_MARK = 'opencode.agy.prompt';

function promptBlocks(message: HostMessage): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const part of (Array.isArray(message.content) ? message.content : []) as HostPart[]) {
    if (part.type === 'text' && typeof part.text === 'string') {
      blocks.push({ type: 'text', text: part.text });
      continue;
    }
    const source = part.type === 'media' ? part.media?.source : undefined;
    if (typeof source?.data === 'string' && typeof source.mediaType === 'string') {
      if (source.mediaType.startsWith('image/')) {
        blocks.push({ type: 'image', data: source.data, mimeType: source.mediaType });
      } else {
        const name = typeof part.filename === 'string' ? part.filename : 'attachment';
        blocks.push({
          type: 'resource',
          resource: {
            uri: `attachment://${encodeURIComponent(name)}`,
            mimeType: source.mediaType,
            blob: source.data,
          },
        });
      }
    } else if (typeof source?.url === 'string') {
      blocks.push({ type: 'text', text: source.url });
    }
  }
  return blocks;
}

/**
 * The submitted prompts a request is about, oldest first: the marked messages
 * among the user messages that end the conversation. OpenCode hands over
 * everything that arrived since the last turn at once, so there can be several,
 * and unmarked messages (a reminder, a notice that a subagent finished) can sit
 * between them; those are left out. A request that continues after an
 * assistant message has none.
 *
 * OpenCode's system prompt and its tool definitions are never part of a
 * prompt. agy runs its own harness with its own instructions and tools;
 * feeding it OpenCode's would make it a model for OpenCode's loop, which the
 * Antigravity terms forbid.
 */
export function typedPrompts(messages: readonly HostMessage[]): TypedPrompt[] {
  const prompts: TypedPrompt[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'user') {
      break;
    }
    if (typeof message.id === 'string' && message.metadata?.[PROMPT_MARK] === true) {
      const blocks = promptBlocks(message);
      if (blocks.length > 0) {
        prompts.unshift({ messageID: message.id, blocks });
      }
    }
  }
  return prompts;
}

export interface ToolCall {
  toolCallId: string;
  name?: string;
  kind?: string;
  title?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  locations?: { path: string }[];
  content?: ToolContent[];
}

type ToolContent =
  | { type: 'content'; content: { type: string; text?: string } }
  | { type: 'diff'; path: string }
  | { type: 'terminal' };

interface PlanEntry {
  content: string;
  status?: string;
}

export type SessionUpdate =
  | { sessionUpdate: 'agent_message_chunk'; content: { type: string; text?: string } }
  | { sessionUpdate: 'agent_thought_chunk'; content: { type: string; text?: string } }
  | ({ sessionUpdate: 'tool_call' | 'tool_call_update' } & ToolCall)
  | { sessionUpdate: 'plan'; entries: PlanEntry[] }
  | { sessionUpdate: 'usage_update'; used: number; size: number }
  | { sessionUpdate: string };

export interface PromptResult {
  stopReason: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    thoughtTokens?: number;
    totalTokens?: number;
  };
}

/** One question for OpenCode's permission rules. */
export interface PermissionCheck {
  action: string;
  resources: string[];
  /** Patterns OpenCode stores for "always allow". Absent when that would be too broad. */
  save?: string[];
}

/**
 * The action of a request that cannot be matched against the user's rules. The
 * plugin makes OpenCode ask about it every time.
 */
export const UNMATCHED_ACTION = 'agy';

const SHELL_KEYWORDS = new Set(
  'if then else elif fi for while until do done case esac function select eval source . { } !'.split(
    ' ',
  ),
);
const ASSIGNMENTS = /^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/;

/**
 * The commands of a shell line, or nothing when the line cannot be taken apart
 * safely (substitutions, subshells, heredocs, control flow, open quotes).
 * Rules such as `sudo *` are anchored at the start of a command, so a chain
 * like `cd /tmp && sudo x` has to be checked command by command.
 */
export function shellCommands(line: string): string[] | undefined {
  const commands: string[] = [];
  let current = '';
  let quote: string | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] ?? '';
    const next = line[index + 1];
    if (char === '\\' && quote !== "'") {
      current += char + (next ?? '');
      index += 1;
    } else if (quote) {
      if (quote === '"' && (char === '`' || (char === '$' && next === '('))) {
        return undefined;
      }
      quote = char === quote ? undefined : quote;
      current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if ('`()'.includes(char) || (char === '$' && next === '(') || char + next === '<<') {
      return undefined;
    } else if (char === '&' && (line[index - 1] === '>' || next === '>')) {
      // `2>&1` and `&>file` redirect; they do not end a command.
      current += char;
    } else if ('\n;|&'.includes(char)) {
      commands.push(current);
      current = '';
      // `&&`, `||` and `|&` are one separator.
      if (next === char || (char === '|' && next === '&')) {
        index += 1;
      }
    } else {
      current += char;
    }
  }
  if (quote) {
    return undefined;
  }
  const found = [...commands, current].map((command) => command.trim()).filter(Boolean);
  const words = found.map((command) => command.replace(ASSIGNMENTS, '').split(/\s/)[0] ?? '');
  return found.length === 0 || words.some((word) => SHELL_KEYWORDS.has(word)) ? undefined : found;
}

function unique(values: string[]): string[] {
  return [...new Set(values)].filter(Boolean);
}

function toolPaths(tool: ToolCall, cwd: string): string[] {
  const found = (tool.locations ?? []).map((location) => location.path);
  for (const item of tool.content ?? []) {
    if (item.type === 'diff') {
      found.push(item.path);
    }
  }
  return unique(found).map((path) => resolve(cwd, path));
}

/**
 * What to ask OpenCode's permission rules about an agy permission request,
 * named the way OpenCode names its own tools so that the user's `shell`,
 * `edit`, `read` and `external_directory` rules apply. Every check has to
 * pass.
 *
 * - A command line is checked command by command, with and without leading
 *   variable assignments.
 * - A path outside the session's directory is checked as an external
 *   directory first, as OpenCode does for its own tools. Paths inside it are
 *   given relative to it.
 * - A request that does not say what it touches, or a command line that
 *   cannot be taken apart, becomes an unmatched action, with nothing saved for
 *   "always allow".
 */
export function permissionChecks(tool: ToolCall, cwd: string): PermissionCheck[] {
  const label = tool.title ?? tool.name ?? 'tool';
  const unmatched = [
    { action: UNMATCHED_ACTION, resources: [`${tool.name ?? tool.kind ?? 'tool'}: ${label}`] },
  ];
  if (tool.kind === 'execute') {
    const line = (tool.rawInput as { CommandLine?: unknown } | undefined)?.CommandLine;
    const commands = typeof line === 'string' ? shellCommands(line) : undefined;
    if (!commands) {
      return unmatched;
    }
    const [only] = commands;
    return [
      {
        action: 'shell',
        resources: unique(
          commands.flatMap((command) => [command, command.replace(ASSIGNMENTS, '')]),
        ),
        // One plain command is safe to remember as it is; a pattern or a chain is not.
        ...(commands.length === 1 && only && !/[*?]/.test(only) ? { save: [only] } : {}),
      },
    ];
  }
  const action =
    tool.kind === 'edit' || tool.kind === 'delete' || tool.kind === 'move'
      ? 'edit'
      : tool.kind === 'read' || tool.kind === 'search'
        ? 'read'
        : undefined;
  const paths = action ? toolPaths(tool, cwd) : [];
  if (!action || paths.length === 0) {
    return unmatched;
  }
  const inside = (path: string) => {
    const from = relative(cwd, path);
    return from !== '..' && !from.startsWith('../');
  };
  const outside = paths.filter((path) => !inside(path));
  const resources = paths.map((path) => (inside(path) ? relative(cwd, path) || '.' : path));
  return [
    ...(outside.length > 0
      ? [
          {
            action: 'external_directory',
            resources: unique(outside.map((path) => `${dirname(path)}/*`)),
          },
        ]
      : []),
    { action, resources, save: resources },
  ];
}

export interface PermissionOption {
  optionId: string;
  kind: string;
}

export type PermissionOutcome =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' };

/** Only the one-time options are used: OpenCode keeps "always" decisions itself. */
export function permissionOutcome(
  options: readonly PermissionOption[],
  allowed: boolean,
): PermissionOutcome {
  const kind = allowed ? 'allow_once' : 'reject_once';
  const option = options.find((candidate) => candidate.kind === kind);
  return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
}

function toolOutput(tool: ToolCall): string {
  const parts: string[] = [];
  for (const item of tool.content ?? []) {
    if (item.type === 'content' && item.content.text) {
      parts.push(item.content.text);
    } else if (item.type === 'diff') {
      parts.push(`Edited ${item.path}`);
    }
  }
  if (parts.length > 0) {
    return parts.join('\n');
  }
  const output = (tool.rawOutput as { output?: unknown } | undefined)?.output;
  if (typeof output === 'string' && output) {
    return output;
  }
  return tool.status === 'failed' ? 'Failed' : 'Done';
}

function finishReason(stopReason: string): LanguageModelV3FinishReason {
  // Everything else is `other`, including agy's `max_tokens`: `length` would
  // make OpenCode ask for a continuation, which this provider never serves.
  const unified =
    stopReason === 'end_turn' ? 'stop' : stopReason === 'refusal' ? 'content-filter' : 'other';
  return { unified, raw: stopReason };
}

interface ToolState {
  /** Everything agy has said about the call so far, newest fields winning. */
  call: ToolCall;
  name: string;
  called: boolean;
  done: boolean;
}

/**
 * Turns the updates of one agy turn into stream parts. Every tool call is
 * marked `providerExecuted`: agy already ran it, and OpenCode only shows it.
 */
export class TurnStream {
  #block: { type: 'text' | 'reasoning'; id: string } | undefined;
  #blocks = 0;
  #tools = new Map<string, ToolState>();
  #plan = '';
  #used: number | undefined;

  constructor(private readonly emit: (part: LanguageModelV3StreamPart) => void) {}

  update(update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        this.#delta('text', (update as { content: { text?: string } }).content.text);
        break;
      case 'agent_thought_chunk':
        this.#delta('reasoning', (update as { content: { text?: string } }).content.text);
        break;
      case 'tool_call':
      case 'tool_call_update':
        this.tool(update as ToolCall);
        break;
      case 'plan':
        this.#showPlan((update as { entries?: PlanEntry[] }).entries ?? []);
        break;
      case 'usage_update':
        this.#used = (update as { used: number }).used;
        break;
      default:
    }
  }

  /**
   * Records what agy said about a tool call and returns everything known about
   * it. The call is announced once and gets one result.
   */
  tool(tool: ToolCall): ToolCall {
    let state = this.#tools.get(tool.toolCallId);
    if (!state) {
      this.#end();
      state = {
        call: tool,
        name: tool.name ?? tool.kind ?? 'tool',
        called: false,
        done: false,
      };
      this.#tools.set(tool.toolCallId, state);
      this.emit({
        type: 'tool-input-start',
        id: tool.toolCallId,
        toolName: state.name,
        providerExecuted: true,
        dynamic: true,
        ...(tool.title ? { title: tool.title } : {}),
      });
    } else {
      state.call = { ...state.call, ...tool };
    }
    const finished = tool.status === 'completed' || tool.status === 'failed';
    // The input can arrive after the call is first mentioned, so the call is
    // announced when its input is known, or when it ends without one.
    if (state.call.rawInput !== undefined || finished) {
      this.#call(state);
    }
    if (finished && !state.done) {
      state.done = true;
      this.emit({
        type: 'tool-result',
        toolCallId: tool.toolCallId,
        toolName: state.name,
        result: toolOutput(state.call),
        isError: tool.status === 'failed',
        dynamic: true,
      });
    }
    return state.call;
  }

  /**
   * Closes whatever is still open: the current text block, and tool calls
   * without a result. Used when a turn ends for any reason, so no part is left
   * hanging in OpenCode.
   */
  settle(reason: string): void {
    this.#end();
    for (const state of this.#tools.values()) {
      this.#call(state);
      if (!state.done) {
        state.done = true;
        this.emit({
          type: 'tool-result',
          toolCallId: state.call.toolCallId,
          toolName: state.name,
          result: `Not finished (${reason})`,
          isError: true,
          dynamic: true,
        });
      }
    }
  }

  finish(result: PromptResult): void {
    this.settle(result.stopReason);
    const usage = result.usage ?? {};
    const reasoning = usage.thoughtTokens;
    // agy reports the sum over every model call of the turn. OpenCode reads a
    // message's input tokens as the context size, so the context agy reports
    // is used there instead; the true totals stay in `raw`.
    const input = this.#used ?? usage.inputTokens;
    this.emit({
      type: 'finish',
      finishReason: finishReason(result.stopReason),
      usage: {
        inputTokens: {
          total: input,
          noCache: input,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: {
          total: usage.outputTokens,
          text:
            usage.outputTokens === undefined ? undefined : usage.outputTokens - (reasoning ?? 0),
          reasoning,
        },
        raw: usage,
      },
    });
  }

  #call(state: ToolState): void {
    if (state.called) {
      return;
    }
    state.called = true;
    const id = state.call.toolCallId;
    const input = JSON.stringify(state.call.rawInput ?? {});
    this.emit({ type: 'tool-input-delta', id, delta: input });
    this.emit({ type: 'tool-input-end', id });
    this.emit({
      type: 'tool-call',
      toolCallId: id,
      toolName: state.name,
      input,
      providerExecuted: true,
      dynamic: true,
    });
  }

  /** agy's plan is shown with its thinking, once per change. */
  #showPlan(entries: readonly PlanEntry[]): void {
    const plan = entries
      .map((entry) => `- [${entry.status === 'completed' ? 'x' : ' '}] ${entry.content}`)
      .join('\n');
    if (plan && plan !== this.#plan) {
      this.#plan = plan;
      this.#end();
      this.#delta('reasoning', `Plan:\n${plan}`);
      this.#end();
    }
  }

  #delta(type: 'text' | 'reasoning', delta: string | undefined): void {
    if (!delta) {
      return;
    }
    if (this.#block?.type !== type) {
      this.#end();
      this.#block = { type, id: `${type}-${++this.#blocks}` };
      this.emit({ type: `${type}-start`, id: this.#block.id });
    }
    this.emit({ type: `${type}-delta`, id: this.#block.id, delta });
  }

  #end(): void {
    if (this.#block) {
      this.emit({ type: `${this.#block.type}-end`, id: this.#block.id });
      this.#block = undefined;
    }
  }
}
