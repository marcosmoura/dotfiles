import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

import type { LanguageModelV3StreamPart } from '@ai-sdk/provider';

import { Connection, spawnTransport, type Transport } from '../src/acp.js';
import { Bridge, type BridgeDeps, type TurnInput } from '../src/bridge.js';
import { HEADERS, languageModel, type Prompts } from '../src/model.js';
import type { TypedPrompt } from '../src/turn.js';

const FAKE_AGY = fileURLToPath(new URL('./fake-agy.ts', import.meta.url));

const prompt = (messageID: string, text = 'hi'): TypedPrompt => ({
  messageID,
  blocks: [{ type: 'text', text }],
});
const BLOCKS = prompt('msg_1').blocks;

interface Message {
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: any;
}

type Reply = (agent: FakeAgent, message: Message) => void;

/** A scripted stand-in for one `agy acp` process: `serve` answers each client request. */
class FakeAgent implements Transport {
  readonly received: Message[] = [];
  closes = 0;
  /** A process that takes its time to die: the close is only seen when `die` is called. */
  lingers = false;
  #line: (line: string) => void = () => {};
  #close: (reason: string) => void = () => {};

  constructor(private readonly serve: Reply) {}

  send(line: string): void {
    const message = JSON.parse(line) as Message;
    this.received.push(message);
    queueMicrotask(() => this.serve(this, message));
  }
  onLine(listener: (line: string) => void): void {
    this.#line = listener;
  }
  onClose(listener: (reason: string) => void): void {
    this.#close = listener;
  }
  close(): void {
    this.closes += 1;
    if (!this.lingers) {
      this.die();
    }
  }

  die(): void {
    this.#close('Antigravity CLI exited');
  }
  raw(line: string): void {
    this.#line(line);
  }
  push(message: Message): void {
    this.raw(JSON.stringify({ jsonrpc: '2.0', ...message }));
  }
  update(update: object): void {
    this.push({ method: 'session/update', params: { sessionId: 'agy-1', update } });
  }
  methods(): (string | undefined)[] {
    return this.received.map((message) => message.method);
  }
  prompts(): Message[] {
    return this.received.filter((message) => message.method === 'session/prompt');
  }
}

const done: Reply = (self, message) =>
  self.push({ id: message.id, result: { stopReason: 'end_turn' } });

/** Answers the session setup; `prompt` decides how a turn goes. */
function agent(onPrompt: Reply, extra: Record<string, Reply> = {}) {
  const replies: Record<string, Reply> = {
    initialize: (self, message) => self.push({ id: message.id, result: { protocolVersion: 1 } }),
    'session/new': (self, message) => self.push({ id: message.id, result: { sessionId: 'agy-1' } }),
    'session/resume': (self, message) => self.push({ id: message.id, result: {} }),
    'session/set_config_option': (self, message) => self.push({ id: message.id, result: {} }),
    'session/prompt': onPrompt,
    ...extra,
  };
  return new FakeAgent((self, message) => {
    if (message.method) {
      replies[message.method]?.(self, message);
    }
  });
}

/** `servers` are handed out one per started process; the last one is reused. */
function setup(servers: FakeAgent | FakeAgent[], overrides: Partial<BridgeDeps> = {}) {
  const queue = Array.isArray(servers) ? servers : [servers];
  const stored = new Map<string, unknown>();
  const asked: unknown[] = [];
  const offered: string[][] = [];
  const host = { directory: '/work' };
  let connects = 0;
  const bridge = new Bridge({
    connect: () => {
      connects += 1;
      return queue[Math.min(connects, queue.length) - 1] as FakeAgent;
    },
    storage: {
      get: async (key) => stored.get(key),
      set: async (key, value) => void stored.set(key, value),
      remove: async (key) => void stored.delete(key),
    },
    directory: async () => host.directory,
    askPermission: async (_turn, checks) => {
      asked.push(checks);
      return 'allow';
    },
    offered: (models) => void offered.push(models),
    version: '0.0.0',
    cancelGrace: 20,
    ...overrides,
  });
  const parts: LanguageModelV3StreamPart[] = [];
  const turn: TurnInput = {
    sessionID: 'ses_1',
    prompts: [prompt('msg_1')],
    model: 'gemini-4-neon',
    emit: (part) => void parts.push(part),
  };
  return { bridge, stored, asked, offered, parts, turn, host, connects: () => connects };
}

const until = async (condition: () => boolean) => {
  while (!condition()) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const texts = (parts: LanguageModelV3StreamPart[]) =>
  parts.flatMap((part) => (part.type === 'text-delta' ? [part.delta] : []));
const silently = async <T>(method: 'error' | 'warn', run: () => Promise<T>) => {
  const original = console[method];
  const logged: unknown[] = [];
  console[method] = (...args: unknown[]) => void logged.push(args);
  try {
    return { result: await run(), logged };
  } finally {
    console[method] = original;
  }
};

describe('Bridge', () => {
  test('runs a turn in a new agy session and remembers it', async () => {
    const transport = agent((self, message) => {
      self.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello' },
      });
      done(self, message);
    });
    const { bridge, stored, parts, turn } = setup(transport);

    await bridge.run({ ...turn, effort: 'high', agent: 'build' });

    expect(transport.methods()).toEqual([
      'initialize',
      'session/new',
      'session/set_config_option',
      'session/set_config_option',
      'session/set_config_option',
      'session/prompt',
    ]);
    expect(transport.received[0]?.params).toEqual({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'opencode-agy', title: 'OpenCode', version: '0.0.0' },
    });
    expect(transport.received[1]?.params).toEqual({ cwd: '/work', mcpServers: [] });
    expect(transport.received.slice(2, 5).map((message) => message.params)).toEqual([
      { sessionId: 'agy-1', configId: 'model', value: 'gemini-4-neon' },
      { sessionId: 'agy-1', configId: 'thought_level', value: 'high' },
      { sessionId: 'agy-1', configId: 'mode', value: 'default' },
    ]);
    expect(transport.received[5]?.params).toEqual({ sessionId: 'agy-1', prompt: BLOCKS });
    expect(stored.get('session/ses_1')).toEqual({
      id: 'agy-1',
      cwd: '/work',
      effort: null,
      sent: ['msg_1'],
    });
    expect(parts.map((part) => part.type)).toEqual([
      'text-start',
      'text-delta',
      'text-end',
      'finish',
    ]);
  });

  test('the next turn reuses the server and only sets what changed', async () => {
    const transport = agent(done);
    const { bridge, turn, connects } = setup(transport);

    await bridge.run({ ...turn, agent: 'build' });
    transport.received.length = 0;
    await bridge.run({ ...turn, prompts: [prompt('msg_2')], agent: 'plan' });

    expect(transport.received.map((message) => [message.method, message.params.value])).toEqual([
      ['session/set_config_option', 'plan'],
      ['session/prompt', undefined],
    ]);
    expect(connects()).toBe(1);
  });

  test('sends prompts that arrived together as one turn, in order', async () => {
    const transport = agent(done);
    const { bridge, stored, turn } = setup(transport);

    await bridge.run({ ...turn, prompts: [prompt('msg_1', 'one'), prompt('msg_2', 'two')] });

    expect(transport.prompts()[0]?.params.prompt).toEqual([
      { type: 'text', text: 'one' },
      { type: 'text', text: 'two' },
    ]);
    expect(stored.get('session/ses_1')).toMatchObject({ sent: ['msg_1', 'msg_2'] });
  });

  test('never sends a message twice, even an older one or after a restart', async () => {
    const transport = agent(done);
    const { bridge, stored, turn } = setup(transport);

    await bridge.run(turn);
    await bridge.run({ ...turn, prompts: [prompt('msg_2')] });
    await expect(bridge.run(turn)).rejects.toThrow('already sent');
    // Only what is new in a batch goes out.
    await bridge.run({ ...turn, prompts: [prompt('msg_2'), prompt('msg_3', 'new')] });
    expect(transport.prompts().at(-1)?.params.prompt).toEqual([{ type: 'text', text: 'new' }]);

    const restarted = setup(agent(done));
    restarted.stored.set('session/ses_1', stored.get('session/ses_1'));
    await expect(restarted.bridge.run(turn)).rejects.toThrow('already sent');
    expect(restarted.connects()).toBe(0);
    expect(transport.prompts()).toHaveLength(3);
  });

  test('resumes the saved agy session after a restart', async () => {
    const transport = agent(done);
    const { bridge, stored, turn } = setup(transport);
    // The first version of the plugin saved only the agy session ID.
    stored.set('session/ses_1', 'agy-1');

    await bridge.run(turn);

    expect(transport.methods()).not.toContain('session/new');
    expect(transport.received[1]).toMatchObject({
      method: 'session/resume',
      params: { sessionId: 'agy-1', cwd: '/work' },
    });
    expect(stored.get('session/ses_1')).toMatchObject({ id: 'agy-1', sent: ['msg_1'] });
  });

  test('starts a new agy session, without replaying history, when the saved one is gone', async () => {
    const transport = agent(done, {
      'session/resume': (self, message) =>
        self.push({
          id: message.id,
          error: { code: -32_603, message: 'Failed to read session agy-old; retry' },
        }),
    });
    const { bridge, stored, turn } = setup(transport);
    stored.set('session/ses_1', { id: 'agy-old', cwd: '/work', effort: null, sent: ['msg_0'] });

    const { logged } = await silently('warn', () => bridge.run(turn));

    expect(logged).toHaveLength(1);
    expect(stored.get('session/ses_1')).toMatchObject({ id: 'agy-1', sent: ['msg_0', 'msg_1'] });
    expect(transport.received.at(-1)?.params.prompt).toEqual(BLOCKS);
  });

  test('keeps the saved session, and stops the server, when resuming fails otherwise', async () => {
    const transport = agent(done, {
      'session/resume': (self, message) =>
        self.push({ id: message.id, error: { code: -32_603, message: 'backend unavailable' } }),
    });
    const { bridge, stored, turn } = setup(transport);
    stored.set('session/ses_1', { id: 'agy-old', cwd: '/work', effort: null, sent: [] });

    await expect(bridge.run(turn)).rejects.toThrow('backend unavailable');

    expect(transport.methods()).not.toContain('session/new');
    expect(stored.get('session/ses_1')).toMatchObject({ id: 'agy-old' });
    expect(transport.closes).toBe(1);
  });

  test('starts over in a new server when the OpenCode session moved', async () => {
    const first = agent(done);
    const second = agent(done);
    const { bridge, stored, turn, host } = setup([first, second]);

    await bridge.run(turn);
    host.directory = '/elsewhere';
    await bridge.run({ ...turn, prompts: [prompt('msg_2')] });

    expect(first.closes).toBe(1);
    expect(second.methods()).toEqual([
      'initialize',
      'session/new',
      'session/set_config_option',
      'session/set_config_option',
      'session/prompt',
    ]);
    expect(second.received[1]?.params.cwd).toBe('/elsewhere');
    expect(stored.get('session/ses_1')).toMatchObject({ cwd: '/elsewhere' });
  });

  test('each OpenCode session gets its own server', async () => {
    const first = agent(done);
    const second = agent(done);
    const { bridge, turn } = setup([first, second]);

    await bridge.run(turn);
    await bridge.run({ ...turn, sessionID: 'ses_2' });

    expect(first.prompts()).toHaveLength(1);
    expect(second.prompts()).toHaveLength(1);
  });

  describe('session options', () => {
    const options = (mode: string, level = 'high') => [
      { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
      { id: 'thought_level', currentValue: level, options: [{ value: 'low' }, { value: 'high' }] },
      { id: 'mode', currentValue: mode, options: [{ value: 'default' }, { value: 'plan' }] },
    ];
    const reporting = () => {
      let level = 'high';
      return agent(done, {
        'session/new': (self, message) =>
          self.push({
            id: message.id,
            result: { sessionId: 'agy-1', configOptions: options('default') },
          }),
        'session/set_config_option': (self, message) => {
          const { configId, value } = message.params;
          level = configId === 'thought_level' ? value : level;
          self.push({
            id: message.id,
            result: { configOptions: options(configId === 'mode' ? value : 'default', level) },
          });
        },
      });
    };
    const sets = (transport: FakeAgent) =>
      transport.received
        .filter((message) => message.method === 'session/set_config_option')
        .map((message) => message.params.value);

    test("follows agy's own changes, and only selects what it offers", async () => {
      const transport = reporting();
      const { bridge, offered, turn } = setup(transport);

      // What agy reports as current is not set again.
      await bridge.run({ ...turn, agent: 'plan' });
      expect(sets(transport)).toEqual(['plan']);
      expect(offered).toEqual([['gemini-4-neon']]);

      // agy left plan mode by itself, so the next plan turn selects it again.
      transport.update({
        sessionUpdate: 'config_option_update',
        configOptions: options('default'),
      });
      await bridge.run({ ...turn, prompts: [prompt('msg_2')], agent: 'plan' });
      expect(sets(transport)).toEqual(['plan', 'plan']);

      await expect(
        bridge.run({ ...turn, prompts: [prompt('msg_3')], model: 'claude-opus-5-5' }),
      ).rejects.toThrow('does not offer "claude-opus-5-5"');
      expect(transport.prompts()).toHaveLength(2);
    });

    test('goes back to the level the session started with when no variant is chosen', async () => {
      const transport = reporting();
      const { bridge, stored, turn } = setup(transport);

      await bridge.run({ ...turn, effort: 'low' });
      await bridge.run({ ...turn, prompts: [prompt('msg_2')] });

      expect(stored.get('session/ses_1')).toMatchObject({ effort: 'high' });
      expect(sets(transport)).toEqual(['low', 'high']);
    });

    test('forgets what was offered when agy does not say after a model change', async () => {
      const transport = agent(done, {
        'session/new': (self, message) =>
          self.push({
            id: message.id,
            result: {
              sessionId: 'agy-1',
              configOptions: [
                { id: 'model', currentValue: 'a', options: [{ value: 'a' }, { value: 'b' }] },
                { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }] },
              ],
            },
          }),
      });
      const { bridge, turn } = setup(transport);

      // `xhigh` exists only for model b, which agy would have reported.
      await bridge.run({ ...turn, model: 'b', effort: 'xhigh' });

      expect(sets(transport)).toEqual(['b', 'xhigh', 'default']);
    });
  });

  describe('permission requests', () => {
    const toolCall = {
      toolCallId: 'call_1',
      name: 'run_command',
      kind: 'execute',
      title: 'ls',
      rawInput: { CommandLine: 'ls' },
    };
    const options = [
      { optionId: 'allow', kind: 'allow_once' },
      { optionId: 'deny', kind: 'reject_once' },
    ];
    /** Announces a call, asks about it, and ends the turn once it has an answer or a cancel. */
    const asking = () =>
      agent(
        (self, message) => {
          self.update({ sessionUpdate: 'tool_call', ...toolCall, status: 'pending' });
          // The request itself is shorter than the call announced before it.
          self.push({
            id: 'p1',
            method: 'session/request_permission',
            params: { sessionId: 'agy-1', toolCall: { toolCallId: 'call_1' }, options },
          });
          const answered = setInterval(() => {
            if (self.received.some((reply) => reply.id === 'p1')) {
              clearInterval(answered);
              const cancelled = self.methods().includes('session/cancel');
              self.push({
                id: message.id,
                result: { stopReason: cancelled ? 'cancelled' : 'end_turn' },
              });
            }
          }, 1);
        },
        { 'session/cancel': () => {} },
      );
    const answer = (transport: FakeAgent) =>
      transport.received.find((message) => message.id === 'p1')?.result;

    test('asks OpenCode with everything known about the call and sends the answer back', async () => {
      const transport = asking();
      const seen: unknown[] = [];
      const { bridge, turn } = setup(transport, {
        askPermission: async (who, checks, metadata) => {
          seen.push({ who, checks, metadata });
          return 'deny';
        },
      });

      await bridge.run({ ...turn, agent: 'build' });

      expect(seen).toEqual([
        {
          who: expect.objectContaining({ sessionID: 'ses_1', agent: 'build' }),
          checks: [{ action: 'shell', resources: ['ls'], save: ['ls'] }],
          metadata: { tool: 'run_command', title: 'ls', input: { CommandLine: 'ls' } },
        },
      ]);
      expect(answer(transport)).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
      expect(transport.methods()).not.toContain('session/cancel');
    });

    test('allows the call when OpenCode does', async () => {
      const transport = asking();
      const { bridge, turn } = setup(transport);

      await bridge.run(turn);

      expect(answer(transport)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    });

    test('a plain rejection ends the turn', async () => {
      const transport = asking();
      const { bridge, parts, turn } = setup(transport, { askPermission: async () => 'stop' });

      await bridge.run(turn);

      expect(answer(transport)).toEqual({ outcome: { outcome: 'cancelled' } });
      expect(transport.methods()).toContain('session/cancel');
      expect(parts.at(-1)).toMatchObject({ finishReason: { raw: 'cancelled' } });
    });

    test('a request without a running turn is answered as cancelled', async () => {
      const transport = agent(done);
      const { bridge, asked, turn } = setup(transport);
      await bridge.run(turn);

      transport.push({
        id: 'p9',
        method: 'session/request_permission',
        params: { sessionId: 'agy-1', toolCall: { toolCallId: 'x' }, options: [] },
      });
      await until(() => transport.received.some((message) => message.id === 'p9'));

      expect(transport.received.at(-1)?.result).toEqual({ outcome: { outcome: 'cancelled' } });
      expect(asked).toEqual([]);
    });
  });

  test('aborting cancels the agy turn', async () => {
    const transport = agent(() => {}, {
      'session/cancel': (self) =>
        self.push({ id: self.prompts()[0]?.id, result: { stopReason: 'cancelled' } }),
    });
    const { bridge, parts, turn } = setup(transport);
    const abort = new AbortController();

    const running = bridge.run({ ...turn, signal: abort.signal });
    await until(() => transport.prompts().length === 1);
    abort.abort();
    await running;

    expect(transport.received.at(-1)).toMatchObject({
      method: 'session/cancel',
      params: { sessionId: 'agy-1' },
    });
    expect(parts.at(-1)).toMatchObject({ finishReason: { unified: 'other', raw: 'cancelled' } });
    expect(transport.closes).toBe(0);
  });

  test('a turn stopped before it started does nothing at all', async () => {
    const transport = agent(done);
    const { bridge, parts, stored, turn, connects } = setup(transport);
    const abort = new AbortController();
    abort.abort();

    await bridge.run({ ...turn, signal: abort.signal });

    expect(connects()).toBe(0);
    expect(parts.at(-1)).toMatchObject({ finishReason: { raw: 'cancelled' } });
    // Not marked as sent, so the same message can still go out later.
    expect(stored.get('session/ses_1')).toBeUndefined();
  });

  test('a turn stopped while agy was starting sends no prompt', async () => {
    const abort = new AbortController();
    const transport = agent(done, {
      'session/set_config_option': (self, message) => {
        abort.abort();
        self.push({ id: message.id, result: {} });
      },
    });
    const { bridge, parts, stored, turn } = setup(transport);

    await bridge.run({ ...turn, signal: abort.signal });

    expect(transport.methods()).not.toContain('session/prompt');
    expect(transport.methods()).not.toContain('session/cancel');
    expect(parts.at(-1)).toMatchObject({ finishReason: { raw: 'cancelled' } });
    expect(stored.get('session/ses_1')).toMatchObject({ sent: [] });
  });

  test('stops an agy that does not confirm a cancel; the next turn starts a new one', async () => {
    // The first server neither answers nor exits promptly when stopped.
    const stuck = agent(() => {});
    stuck.lingers = true;
    const fresh = agent(done);
    const { bridge, parts, turn, connects } = setup([stuck, fresh]);
    const abort = new AbortController();

    const running = bridge.run({ ...turn, signal: abort.signal });
    await until(() => stuck.prompts().length === 1);
    abort.abort();
    // Typed while the cancelled turn is still winding down.
    const next = bridge.run({ ...turn, prompts: [prompt('msg_2', 'again')] });
    await Promise.all([running, next]);

    expect(parts.some((part) => part.type === 'finish')).toBe(true);
    expect(stuck.closes).toBe(1);
    expect(stuck.prompts()).toHaveLength(1);
    expect(connects()).toBe(2);
    expect(fresh.methods()).toContain('session/resume');
    expect(fresh.prompts()[0]?.params.prompt).toEqual([{ type: 'text', text: 'again' }]);

    // The old process finally going away does not disturb the new one.
    stuck.die();
    await bridge.run({ ...turn, prompts: [prompt('msg_3')] });
    expect(connects()).toBe(2);
  });

  test('turns of one session run one after the other, in one agy session', async () => {
    const release = new Set<string>();
    const transport = agent((self, message) => {
      // Answers only when asked to, so both turns are in flight together.
      const text = message.params.prompt[0].text as string;
      const answered = setInterval(() => {
        if (release.has(text)) {
          clearInterval(answered);
          self.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
          done(self, message);
        }
      }, 1);
    });
    const { bridge, turn, connects } = setup(transport);
    const first: LanguageModelV3StreamPart[] = [];
    const second: LanguageModelV3StreamPart[] = [];

    // Both arrive before the session exists.
    const one = bridge.run({
      ...turn,
      prompts: [prompt('msg_1', 'one')],
      emit: (part) => void first.push(part),
    });
    const two = bridge.run({
      ...turn,
      prompts: [prompt('msg_2', 'two')],
      emit: (part) => void second.push(part),
    });
    await until(() => transport.prompts().length === 1);
    await pause(5);
    expect(transport.prompts()).toHaveLength(1);

    release.add('one').add('two');
    await Promise.all([one, two]);

    expect(texts(first)).toEqual(['one']);
    expect(texts(second)).toEqual(['two']);
    expect(connects()).toBe(1);
    expect(transport.methods().filter((method) => method === 'session/new')).toHaveLength(1);
  });

  test('a turn that cannot be saved as sent still completes', async () => {
    const transport = agent(done);
    let fail = false;
    const base = setup(transport);
    const { bridge, parts, turn } = setup(transport, {
      storage: {
        get: async (key) => base.stored.get(key),
        set: async (key, value) => {
          if (fail) {
            throw new Error('disk full');
          }
          base.stored.set(key, value);
        },
        remove: async () => {},
      },
    });

    await bridge.run(turn);
    fail = true;
    const { logged } = await silently('error', () =>
      bridge.run({ ...turn, prompts: [prompt('msg_2')] }),
    );

    expect(logged).toHaveLength(1);
    expect(parts.filter((part) => part.type === 'finish')).toHaveLength(2);
    // Still not sent twice while the server runs.
    await expect(bridge.run({ ...turn, prompts: [prompt('msg_2')] })).rejects.toThrow(
      'already sent',
    );
  });

  test('explains how to sign in when agy has no credentials', async () => {
    const transport = agent(done, {
      'session/new': (self, message) =>
        self.push({ id: message.id, error: { code: -32_000, message: 'Authentication required' } }),
    });
    const { bridge, turn } = setup(transport);

    await expect(bridge.run(turn)).rejects.toThrow('agy acp --login');
    expect(transport.closes).toBe(1);
  });

  test('stops a server that fails to initialize or speaks another version', async () => {
    const failing = agent(done, {
      initialize: (self, message) =>
        self.push({ id: message.id, error: { code: -32_603, message: 'boom' } }),
    });
    await expect(setup(failing).bridge.run(setup(failing).turn)).rejects.toThrow('boom');
    expect(failing.closes).toBe(1);

    const newer = agent(done, {
      initialize: (self, message) => self.push({ id: message.id, result: { protocolVersion: 2 } }),
    });
    await expect(setup(newer).bridge.run(setup(newer).turn)).rejects.toThrow('ACP version 2');
    expect(newer.closes).toBe(1);
  });

  test('starts a server again after it exited, and resumes', async () => {
    const first = agent(done);
    const second = agent(done);
    const { bridge, turn, connects } = setup([first, second]);

    await bridge.run(turn);
    first.die();
    await bridge.run({ ...turn, prompts: [prompt('msg_2')] });

    expect(connects()).toBe(2);
    expect(second.methods()).toContain('session/resume');
  });

  test('stops a server nobody used for a while, and resumes it later', async () => {
    const first = agent(done);
    const second = agent(done);
    const { bridge, turn, connects } = setup([first, second], { idle: 10 });

    await bridge.run(turn);
    await until(() => first.closes === 1);
    await bridge.run({ ...turn, prompts: [prompt('msg_2')] });

    expect(connects()).toBe(2);
    expect(second.methods()).toContain('session/resume');
  });

  test('forgets a deleted session', async () => {
    const transport = agent(done);
    const { bridge, stored, turn } = setup(transport);
    await bridge.run(turn);

    await bridge.forget('ses_1');

    expect(transport.closes).toBe(1);
    expect(stored.has('session/ses_1')).toBe(false);
  });

  test('close stops every server', async () => {
    const first = agent(done);
    const second = agent(done);
    const { bridge, turn } = setup([first, second]);
    await bridge.run(turn);
    await bridge.run({ ...turn, sessionID: 'ses_2' });

    bridge.close();

    expect([first.closes, second.closes]).toEqual([1, 1]);
  });

  test('a turn that fails closes what it left open', async () => {
    const transport = agent((self, message) => {
      self.update({ sessionUpdate: 'tool_call', toolCallId: 'call_1', name: 'run_command' });
      self.push({ id: message.id, error: { code: -32_603, message: 'quota exhausted' } });
    });
    const { bridge, parts, turn } = setup(transport);

    await expect(bridge.run(turn)).rejects.toThrow('quota exhausted');

    expect(parts.at(-1)).toMatchObject({
      type: 'tool-result',
      result: 'Not finished (failed)',
      isError: true,
    });
  });
});

describe('Connection', () => {
  test('survives lines it cannot read and handlers that throw', async () => {
    const transport = new FakeAgent(() => {});
    const { result: connection, logged } = await silently('error', async () => {
      const open = new Connection(transport, {
        notification: () => {
          throw new Error('unexpected shape');
        },
        request: () => {
          throw new Error('cannot answer');
        },
      });
      transport.raw('not json');
      transport.push({ method: 'session/update', params: null });
      transport.push({ id: 'r1', method: 'fs/read_text_file', params: {} });
      await until(() => transport.received.length === 1);
      return open;
    });

    expect(logged).toHaveLength(1);
    expect(transport.received[0]).toMatchObject({
      id: 'r1',
      error: { code: -32_603, message: 'cannot answer' },
    });
    expect(connection.closed).toBe(false);
  });
});

describe('spawnTransport', () => {
  const lines = (transport: Transport) => {
    const seen: any[] = [];
    transport.onLine((line) => seen.push(JSON.parse(line)));
    return seen;
  };
  const closed = (transport: Transport) =>
    new Promise<string>((resolve) => transport.onClose(resolve));

  test('exchanges lines with a real process and sees it exit', async () => {
    const transport = spawnTransport(FAKE_AGY, ['acp']);
    const seen = lines(transport);
    const exited = closed(transport);

    transport.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: {} }));
    transport.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: { prompt: [{ type: 'text', text: 'hi' }] },
      }),
    );
    await until(() => seen.length === 3);

    expect(seen[0]).toMatchObject({ id: 1, result: { sessionId: 'fake-session' } });
    expect(seen[1].params.update.content.text).toBe('é hi');
    expect(seen[2]).toMatchObject({ id: 2, result: { stopReason: 'end_turn' } });

    transport.close();
    expect(await exited).toContain('exited');
  });

  test('says so when the CLI is not installed', async () => {
    const transport = spawnTransport('/nonexistent/agy', ['acp']);
    expect(await closed(transport)).toBe(
      'Antigravity CLI not found: could not run "/nonexistent/agy"',
    );
  });

  test('kills a process that ignores the request to stop', async () => {
    process.env.FAKE_AGY_MODE = 'stubborn';
    try {
      const transport = spawnTransport(FAKE_AGY, ['acp'], 50);
      const seen = lines(transport);
      const exited = closed(transport);
      transport.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
      await until(() => seen.length === 1);

      transport.close();

      expect(await exited).toContain('exited');
    } finally {
      delete process.env.FAKE_AGY_MODE;
    }
  });
});

describe('languageModel', () => {
  const headers = {
    [HEADERS.session]: 'ses_1',
    [HEADERS.kind]: 'primary',
    [HEADERS.effort]: 'low',
  };
  const submitted = (): Prompts => new Map([['ses_1', [prompt('msg_1')]]]);
  // What OpenCode passes is ignored: only the prompts taken from the hook are sent.
  const rewritten = [
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'rewritten' }] },
  ];

  async function read(stream: ReadableStream<LanguageModelV3StreamPart>) {
    const parts: LanguageModelV3StreamPart[] = [];
    for await (const part of stream) {
      parts.push(part);
    }
    return parts;
  }

  test('streams a whole turn for a submitted prompt', async () => {
    const transport = agent(done);
    const prompts = submitted();
    const model = languageModel(setup(transport).bridge, 'gemini-4-neon', prompts);

    const { stream } = await model.doStream({ prompt: rewritten, headers });

    expect((await read(stream)).map((part) => part.type)).toEqual(['stream-start', 'finish']);
    expect(transport.prompts()[0]?.params.prompt).toEqual(BLOCKS);
    expect(transport.received.map((message) => message.params.value).filter(Boolean)).toEqual([
      'gemini-4-neon',
      'low',
      'default',
    ]);
    // Taken once: a second call for the same request has nothing to send.
    expect(prompts.size).toBe(0);
    await expect(model.doStream({ prompt: rewritten, headers })).rejects.toThrow(
      'nothing was sent',
    );
  });

  test('refuses a request without a submitted prompt', async () => {
    const transport = agent(done);
    const { bridge, connects } = setup(transport);

    for (const prompts of [new Map(), new Map([['ses_1', []]])] as Prompts[]) {
      const model = languageModel(bridge, 'gemini-4-neon', prompts);
      await expect(model.doStream({ prompt: rewritten, headers })).rejects.toThrow(
        'nothing was sent',
      );
    }
    expect(connects()).toBe(0);
  });

  test('refuses titles, compaction and one-off generation', async () => {
    const model = languageModel(setup(agent(done)).bridge, 'gemini-4-neon', submitted());

    for (const kind of ['title', 'compaction', 'generate', 'something-new']) {
      await expect(
        model.doStream({ prompt: rewritten, headers: { ...headers, [HEADERS.kind]: kind } }),
      ).rejects.toThrow('whole agent turns');
    }
    await expect(model.doStream({ prompt: rewritten, headers: {} })).rejects.toThrow(
      'whole agent turns',
    );
    await expect(model.doGenerate({ prompt: rewritten, headers })).rejects.toThrow(
      'whole agent turns',
    );
  });

  test('reports a failed turn as a stream error', async () => {
    const transport = agent((self, message) =>
      self.push({ id: message.id, error: { code: -32_603, message: 'quota exhausted' } }),
    );
    const model = languageModel(setup(transport).bridge, 'gemini-4-neon', submitted());

    const { stream } = await model.doStream({ prompt: rewritten, headers });

    expect((await read(stream)).at(-1)).toMatchObject({
      type: 'error',
      error: { message: 'quota exhausted' },
    });
  });
});
