// Runs one `agy acp` server per OpenCode session. A turn sends the submitted
// prompts, forwards agy's updates to OpenCode and puts agy's permission
// requests in front of the user.
import type { LanguageModelV3StreamPart } from '@ai-sdk/provider';

import { AcpError, Connection, type Transport } from './acp.js';
import {
  permissionChecks,
  permissionOutcome,
  TurnStream,
  type PermissionCheck,
  type PermissionOption,
  type PermissionOutcome,
  type PromptResult,
  type SessionUpdate,
  type ToolCall,
  type TypedPrompt,
} from './turn.js';

/** `stop` ends the turn: the user rejected the request without saying why. */
export type PermissionDecision = 'allow' | 'deny' | 'stop';

export interface BridgeDeps {
  /** Starts an ACP server. */
  connect(): Transport;
  /** Where the agy session of each OpenCode session is remembered. */
  storage: {
    get(key: string): Promise<unknown>;
    set(key: string, value: StoredSession): Promise<void>;
    remove(key: string): Promise<void>;
  };
  /** The working directory of an OpenCode session. */
  directory(sessionID: string): Promise<string>;
  askPermission(
    turn: { sessionID: string; agent: string | undefined },
    checks: PermissionCheck[],
    metadata: Record<string, unknown>,
  ): Promise<PermissionDecision>;
  /** Called with the models agy offers this client, when a session reports them. */
  offered?(models: string[]): void;
  version: string;
  /** How long agy gets to confirm a cancelled turn before it is stopped. */
  cancelGrace?: number;
  /** How long an unused server is kept. */
  idle?: number;
}

/** What is kept per OpenCode session. A type alias so it is plain JSON to the host. */
export type StoredSession = {
  /** The agy session. */
  id: string;
  cwd: string;
  /** agy's thinking level when the session was new, used when no variant is chosen. */
  effort: string | null;
  /** OpenCode messages already sent to agy, newest last, so none is sent twice. */
  sent: string[];
};

export interface TurnInput {
  sessionID: string;
  /** The submitted prompts of the request, oldest first. */
  prompts: TypedPrompt[];
  agent?: string;
  model: string;
  effort?: string;
  signal?: AbortSignal;
  emit(part: LanguageModelV3StreamPart): void;
}

interface ConfigOption {
  id: string;
  currentValue?: string;
  options?: { value: string }[];
}

/** A running agy server with the one session it serves. */
interface Agent {
  connection: Connection;
  id: string;
  cwd: string;
  /** agy's session options as agy last reported them. */
  config: Map<string, { value: string | undefined; values: Set<string> | undefined }>;
}

interface Turn {
  sessionID: string;
  agent: string | undefined;
  stream: TurnStream;
  cancelled: boolean;
  cancel(): void;
}

/** Everything about one OpenCode session. */
interface Lane {
  /** Settles when the turn in flight ends; turns of a session run in order. */
  tail: Promise<void>;
  waiting: number;
  agent?: Agent;
  turn?: Turn;
  record?: Partial<StoredSession> & { sent: string[] };
  idle?: ReturnType<typeof setTimeout>;
}

const PROTOCOL_VERSION = 1;
const AUTH_REQUIRED = -32_000;
const METHOD_NOT_FOUND = -32_601;
const CANCEL_GRACE = 10_000;
const IDLE = 5 * 60_000;
const SENT_LIMIT = 200;

function stored(value: unknown): Lane['record'] {
  // The first version kept only the agy session ID.
  if (typeof value === 'string') {
    return { id: value, sent: [] };
  }
  const record = value as (Partial<StoredSession> & { last?: unknown }) | null | undefined;
  if (typeof record?.id !== 'string') {
    return { sent: [] };
  }
  const sent = Array.isArray(record.sent)
    ? record.sent.filter((id) => typeof id === 'string')
    : typeof record.last === 'string'
      ? [record.last]
      : [];
  return {
    id: record.id,
    ...(typeof record.cwd === 'string' ? { cwd: record.cwd } : {}),
    ...(typeof record.effort === 'string' ? { effort: record.effort } : {}),
    sent,
  };
}

export class Bridge {
  #lanes = new Map<string, Lane>();

  constructor(private readonly deps: BridgeDeps) {}

  /** Runs one whole agy turn. Resolves after the `finish` part was emitted. */
  async run(input: TurnInput): Promise<void> {
    const stream = new TurnStream(input.emit);
    let lane = this.#lanes.get(input.sessionID);
    if (!lane) {
      lane = { tail: Promise.resolve(), waiting: 0 };
      this.#lanes.set(input.sessionID, lane);
    }
    const earlier = lane.tail;
    let release = () => {};
    lane.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    lane.waiting += 1;
    clearTimeout(lane.idle);
    await earlier;
    try {
      await this.#turn(lane, input, stream);
    } catch (error) {
      stream.settle('failed');
      if (error instanceof AcpError && error.code === AUTH_REQUIRED) {
        throw new Error(
          'Antigravity is not signed in. Run `agy acp --login` in a terminal, then try again.',
          { cause: error },
        );
      }
      throw error;
    } finally {
      lane.waiting -= 1;
      this.#rest(input.sessionID, lane);
      release();
    }
  }

  /** Forgets a deleted OpenCode session. */
  async forget(sessionID: string): Promise<void> {
    const lane = this.#lanes.get(sessionID);
    if (lane) {
      this.#retire(sessionID, lane);
    }
    await this.deps.storage.remove(`session/${sessionID}`);
  }

  close(): void {
    for (const [sessionID, lane] of this.#lanes) {
      this.#retire(sessionID, lane);
    }
  }

  /** An unused server is stopped after a while; its session is resumed later. */
  #rest(sessionID: string, lane: Lane): void {
    if (lane.waiting > 0) {
      return;
    }
    lane.idle = setTimeout(() => {
      if (lane.waiting === 0) {
        this.#retire(sessionID, lane);
      }
    }, this.deps.idle ?? IDLE);
    lane.idle.unref?.();
  }

  #retire(sessionID: string, lane: Lane): void {
    clearTimeout(lane.idle);
    const agent = lane.agent;
    lane.agent = undefined;
    agent?.connection.close();
    if (lane.waiting === 0 && this.#lanes.get(sessionID) === lane) {
      this.#lanes.delete(sessionID);
    }
  }

  async #turn(lane: Lane, input: TurnInput, stream: TurnStream): Promise<void> {
    // Nothing is started or sent for a turn the user already stopped.
    if (input.signal?.aborted) {
      stream.finish({ stopReason: 'cancelled' });
      return;
    }
    const cwd = await this.deps.directory(input.sessionID);
    const key = `session/${input.sessionID}`;
    lane.record ??= stored(await this.deps.storage.get(key));
    const record = lane.record ?? { sent: [] };
    const prompts = input.prompts.filter((prompt) => !record.sent.includes(prompt.messageID));
    if (prompts.length === 0) {
      throw new Error(
        'This message was already sent to Antigravity, and sending it again could repeat its actions. Type it again to resend it.',
      );
    }

    const agent = await this.#agent(lane, input.sessionID, cwd, record);
    const { connection } = agent;
    await this.#configure(agent, {
      model: input.model,
      thought_level: input.effort ?? record.effort ?? undefined,
      // OpenCode's plan agent must not change files, and its tool limits do
      // not reach agy's tools; agy's own plan mode does.
      mode: input.agent === 'plan' ? 'plan' : 'default',
    });
    // The user may have stopped the turn while agy was being set up.
    if (input.signal?.aborted) {
      stream.finish({ stopReason: 'cancelled' });
      return;
    }

    let stop = (_result: PromptResult) => {};
    const stopped = new Promise<PromptResult>((resolve) => {
      stop = resolve;
    });
    let grace: ReturnType<typeof setTimeout> | undefined;
    const turn: Turn = {
      sessionID: input.sessionID,
      agent: input.agent,
      stream,
      cancelled: false,
      cancel: () => {
        if (turn.cancelled) {
          return;
        }
        turn.cancelled = true;
        connection.notify('session/cancel', { sessionId: agent.id });
        // An agy that does not confirm the cancel may still be working, so its
        // server is stopped. The next turn starts a new one and resumes.
        grace = setTimeout(() => {
          if (lane.agent === agent) {
            lane.agent = undefined;
          }
          connection.close();
          stop({ stopReason: 'cancelled' });
        }, this.deps.cancelGrace ?? CANCEL_GRACE);
      },
    };
    lane.turn = turn;
    input.signal?.addEventListener('abort', turn.cancel, { once: true });
    try {
      const answered = Promise.race([
        connection.request<PromptResult>('session/prompt', {
          sessionId: agent.id,
          prompt: prompts.flatMap((prompt) => prompt.blocks),
        }),
        stopped,
      ]);
      answered.catch(() => {});
      // Remembered only once it has really gone out. A failure to save it must
      // not hide the turn that is now running.
      if (!connection.closed) {
        record.sent = [...record.sent, ...prompts.map((prompt) => prompt.messageID)].slice(
          -SENT_LIMIT,
        );
        await this.#remember(key, record).catch((error: unknown) =>
          console.error('agy: could not save the session:', error),
        );
      }
      stream.finish(await answered);
    } finally {
      clearTimeout(grace);
      input.signal?.removeEventListener('abort', turn.cancel);
      lane.turn = undefined;
    }
  }

  #remember(key: string, record: NonNullable<Lane['record']>): Promise<void> {
    if (record.id === undefined || record.cwd === undefined) {
      return Promise.resolve();
    }
    return this.deps.storage.set(key, {
      id: record.id,
      cwd: record.cwd,
      effort: record.effort ?? null,
      sent: record.sent,
    });
  }

  /** The session's server, started (and its agy session resumed or created) when needed. */
  async #agent(
    lane: Lane,
    sessionID: string,
    cwd: string,
    record: NonNullable<Lane['record']>,
  ): Promise<Agent> {
    const running = lane.agent;
    if (running && !running.connection.closed && running.cwd === cwd) {
      return running;
    }
    lane.agent = undefined;
    running?.connection.close();

    const connection = new Connection(this.deps.connect(), {
      notification: (method, params) => {
        if (method !== 'session/update') {
          return;
        }
        const { update } = params as { update: SessionUpdate };
        if (update.sessionUpdate === 'config_option_update') {
          if (lane.agent?.connection === connection) {
            this.#sync(lane.agent, update);
          }
          return;
        }
        if (lane.agent?.connection === connection) {
          lane.turn?.stream.update(update);
        }
      },
      request: (method, params) => {
        if (method === 'session/request_permission' && lane.agent?.connection === connection) {
          return this.#permission(
            lane,
            lane.agent,
            params as { toolCall: ToolCall; options: PermissionOption[] },
          );
        }
        return Promise.reject(new AcpError(METHOD_NOT_FOUND, `Unsupported method: ${method}`));
      },
    });
    connection.onClose(() => {
      if (lane.agent?.connection === connection) {
        lane.agent = undefined;
      }
    });
    try {
      // No file-system or terminal capabilities: agy reads, edits and runs
      // commands with its own tools.
      const server = await connection.request<{ protocolVersion?: number }>('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'opencode-agy', title: 'OpenCode', version: this.deps.version },
      });
      if (server.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(
          `Antigravity CLI speaks ACP version ${server.protocolVersion}; this plugin needs version ${PROTOCOL_VERSION}`,
        );
      }
      const agent = await this.#open(connection, sessionID, cwd, record);
      lane.agent = agent;
      return agent;
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  async #open(
    connection: Connection,
    sessionID: string,
    cwd: string,
    record: NonNullable<Lane['record']>,
  ): Promise<Agent> {
    const agent = (id: string, reply: object | null): Agent => {
      const opened: Agent = { connection, id, cwd, config: new Map() };
      this.#sync(opened, reply);
      const models = opened.config.get('model')?.values;
      if (models) {
        this.deps.offered?.([...models]);
      }
      return opened;
    };
    // A session that moved to another directory starts over there: agy keeps
    // working in the directory its session was created in.
    if (record.id !== undefined && (record.cwd === undefined || record.cwd === cwd)) {
      try {
        const resumed = await connection.request<object | null>('session/resume', {
          sessionId: record.id,
          cwd,
          mcpServers: [],
        });
        record.cwd = cwd;
        return agent(record.id, resumed);
      } catch (error) {
        // agy answers this way for a conversation it no longer has. Anything
        // else may pass, so the saved conversation is kept.
        if (!(error instanceof AcpError) || !error.message.startsWith('Failed to read session')) {
          throw error;
        }
        console.warn(`agy: session ${record.id} is gone; starting a new one without its history`);
      }
    }
    const created = await connection.request<{ sessionId: string }>('session/new', {
      cwd,
      mcpServers: [],
    });
    const opened = agent(created.sessionId, created);
    record.id = created.sessionId;
    record.cwd = cwd;
    record.effort = opened.config.get('thought_level')?.value ?? null;
    await this.#remember(`session/${sessionID}`, record);
    return opened;
  }

  /** Records the session options from any agy message that carries them. */
  #sync(agent: Agent, message: object | null): boolean {
    const options = (message as { configOptions?: ConfigOption[] } | null)?.configOptions;
    if (!Array.isArray(options)) {
      return false;
    }
    for (const option of options) {
      agent.config.set(option.id, {
        value: option.currentValue,
        values: option.options && new Set(option.options.map((choice) => choice.value)),
      });
    }
    return true;
  }

  async #configure(agent: Agent, options: Record<string, string | undefined>): Promise<void> {
    for (const [configId, value] of Object.entries(options)) {
      if (value === undefined) {
        continue;
      }
      const option = agent.config.get(configId);
      // Only what agy offers this client is ever selected.
      if (option?.values && !option.values.has(value)) {
        throw new Error(`Antigravity does not offer "${value}" as ${configId} here`);
      }
      if (option?.value === value) {
        continue;
      }
      const reply = await agent.connection.request<object | null>('session/set_config_option', {
        sessionId: agent.id,
        configId,
        value,
      });
      if (!this.#sync(agent, reply)) {
        // agy did not say what the options are now. What the others offer can
        // depend on the model, so after a model change that is unknown.
        if (configId === 'model') {
          for (const [id, known] of agent.config) {
            agent.config.set(id, { value: known.value, values: undefined });
          }
        }
        agent.config.set(configId, { value, values: option?.values });
      }
    }
  }

  async #permission(
    lane: Lane,
    agent: Agent,
    params: { toolCall: ToolCall; options: PermissionOption[] },
  ): Promise<{ outcome: PermissionOutcome }> {
    const cancelled = { outcome: { outcome: 'cancelled' } } as const;
    const turn = lane.turn;
    if (!turn || turn.cancelled) {
      return cancelled;
    }
    // The request can be shorter than what agy said about the call before.
    const tool = turn.stream.tool(params.toolCall);
    const decision = await this.deps.askPermission(turn, permissionChecks(tool, agent.cwd), {
      tool: tool.name,
      title: tool.title,
      input: tool.rawInput,
    });
    if (decision === 'stop') {
      turn.cancel();
    }
    return turn.cancelled
      ? cancelled
      : { outcome: permissionOutcome(params.options, decision === 'allow') };
  }
}
