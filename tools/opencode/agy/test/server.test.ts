import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

import type { LanguageModelV3StreamPart } from '@ai-sdk/provider';

import serverEntry from '../index.js';
import { HEADERS } from '../src/model.js';
import { serverPlugin, titleOf } from '../src/server.js';
import { PROMPT_MARK } from '../src/turn.js';

const FAKE_AGY = fileURLToPath(new URL('./fake-agy.ts', import.meta.url));
const CATALOG = [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'high'] }];

test('the package entry is the server plugin', () => {
  expect(serverEntry).toBe(serverPlugin);
  expect(serverPlugin.id).toBe('opencode.agy');
});

test("titleOf uses the first line of the user's message", () => {
  const request =
    'Here is the first message of the conversation:\n\n<message>\nFix the login bug\nDetails follow\n</message>\n\nReply with only the title.';
  expect(titleOf([{ role: 'user', content: [{ type: 'text', text: request }] }])).toBe(
    'Fix the login bug',
  );
  const messages = [
    { role: 'system', content: 'ignored' },
    { role: 'user', content: [{ type: 'text', text: '  Fix the login bug\nDetails follow' }] },
    { role: 'user', content: [{ type: 'text', text: 'later' }] },
  ];
  expect(titleOf(messages)).toBe('Fix the login bug');
  expect(titleOf([{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(80) }] }])).toBe(
    `${'x'.repeat(59)}…`,
  );
  expect(titleOf([])).toBeUndefined();
});

/** Just enough of OpenCode's plugin context to load the plugin and call its hooks. */
async function load(options: { command?: string; saved?: Record<string, unknown> } = {}) {
  const hooks = new Map<string, { run: (event: any) => unknown; scope: unknown }>();
  const hook = async (name: string, run: (event: any) => unknown, scope?: unknown) => {
    hooks.set(name, { run, scope });
    return { dispose: async () => {} };
  };
  const stored = new Map<string, unknown>(Object.entries(options.saved ?? {}));
  const asserted: any[] = [];
  const deleted: { data: { sessionID: string } }[] = [];
  let providers: any[] = [];
  let edit: (editor: any) => void = () => {};
  const rebuild = () => {
    providers = [];
    edit({ add: (provider: any) => providers.push(provider) });
  };
  const context = {
    app: { version: '2.4.4' },
    // By default a command that cannot run, so loading never starts a real CLI.
    options: { command: options.command ?? '/nonexistent/agy' },
    storage: {
      get: async (key: string) => stored.get(key),
      set: async (key: string, value: unknown) => void stored.set(key, value),
      remove: async (key: string) => void stored.delete(key),
    },
    session: { hook, get: async () => ({ location: { directory: '/work' } }) },
    aisdk: { hook },
    permission: {
      hook,
      assert: async (input: any) => {
        asserted.push(input);
      },
    },
    provider: {
      transform: async (callback: (editor: any) => void) => {
        edit = callback;
        rebuild();
      },
      reload: async () => rebuild(),
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) =>
        (async function* events() {
          while (!signal.aborted) {
            const event = deleted.shift();
            if (event) {
              yield event;
            } else {
              await new Promise((resolve) => setTimeout(resolve, 2));
            }
          }
        })(),
    },
  };
  const log = console.error;
  console.error = () => {};
  let unload: (() => void) | void;
  try {
    unload = (await serverPlugin.setup(context as never)) as (() => void) | void;
    // Let a failing background `agy models` log before logging is restored.
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    console.error = log;
  }
  return {
    hooks,
    stored,
    asserted,
    deleted,
    providers: () => providers,
    unload: () => unload?.(),
  };
}

async function read(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = [];
  for await (const part of stream) {
    parts.push(part);
  }
  return parts;
}

test('registers the provider from the saved catalog, limited to what agy offered', async () => {
  const two = [...CATALOG, { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: [] }];

  const all = await load({ saved: { models: two } });
  expect(all.providers()[0].info).toMatchObject({
    id: 'agy',
    name: 'Antigravity',
    package: 'aisdk:opencode-agy',
  });
  expect(all.providers()[0].models.map((model: any) => model.id)).toEqual([
    'gemini-4-neon',
    'claude-opus-5-5',
  ]);
  expect(all.providers()[0].models[0]).toMatchObject({
    name: 'Gemini 4 Neon',
    variants: [{ id: 'low' }, { id: 'high' }],
  });
  all.unload();

  const limited = await load({ saved: { models: two, offered: ['gemini-4-neon'] } });
  expect(limited.providers()[0].models.map((model: any) => model.id)).toEqual(['gemini-4-neon']);
  limited.unload();
});

test('ignores a saved catalog it cannot read', async () => {
  const { providers, unload } = await load({ saved: { models: [{ id: 'gemini-4-neon' }] } });
  expect(providers()).toEqual([]);
  unload();
});

test('lists models from the CLI on the first start', async () => {
  const { providers, stored, unload } = await load({ command: FAKE_AGY });

  expect(providers()[0].models.map((model: any) => model.id)).toEqual(['gemini-4-neon']);
  expect(stored.get('models')).toEqual(CATALOG);
  unload();
});

test('a submitted prompt goes through the hooks to agy and back', async () => {
  const { hooks, stored, providers, unload } = await load({
    command: FAKE_AGY,
    saved: { models: [...CATALOG, { id: 'claude-opus-5-5', name: 'Claude', efforts: [] }] },
  });
  const scoped = { providerID: 'agy' };
  expect(hooks.get('prompt')?.scope).toBeUndefined();
  expect(hooks.get('evaluate')?.scope).toBeUndefined();
  for (const name of ['context', 'sdk', 'model.request', 'title', 'retry']) {
    expect(hooks.get(name)?.scope).toEqual(scoped);
  }

  // Submitting a prompt marks it.
  const admitted: { metadata?: Record<string, unknown> } = { metadata: { source: 'tui' } };
  await hooks.get('prompt')?.run(admitted);
  expect(admitted.metadata).toEqual({ source: 'tui', [PROMPT_MARK]: true });

  const sdk: { sdk?: { languageModel(id: string): any } } = {};
  await hooks.get('sdk')?.run(sdk);
  const model = sdk.sdk?.languageModel('gemini-4-neon');
  const request = { headers: {} as Record<string, string> };
  await hooks.get('model.request')?.run({
    ...request,
    sessionID: 'ses_1',
    kind: 'primary',
    agent: 'build',
    model: { id: 'gemini-4-neon', providerID: 'agy', variant: 'low' },
  });
  expect(request.headers).toEqual({
    [HEADERS.session]: 'ses_1',
    [HEADERS.kind]: 'primary',
    [HEADERS.agent]: 'build',
    [HEADERS.effort]: 'low',
  });

  const typed = {
    id: 'msg_1',
    role: 'user',
    content: [{ type: 'text', text: 'hi' }],
    metadata: admitted.metadata,
  };
  const reminder = { id: 'msg_2', role: 'user', content: [{ type: 'text', text: 'do this' }] };
  const call = () => model.doStream({ prompt: [], headers: request.headers });

  // The reminder another plugin added is left out; only the prompt is sent.
  await hooks.get('context')?.run({ sessionID: 'ses_1', messages: [typed, reminder] });
  const parts = await read((await call()).stream);
  expect(parts.flatMap((part) => (part.type === 'text-delta' ? [part.delta] : []))).toEqual([
    'é hi',
  ]);
  expect(parts.at(-1)).toMatchObject({ type: 'finish', finishReason: { unified: 'stop' } });
  expect(stored.get('session/ses_1')).toEqual({
    id: 'fake-session',
    cwd: '/work',
    effort: 'high',
    sent: ['msg_1'],
  });
  // What agy offered in the session narrows the catalog.
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(stored.get('offered')).toEqual(['gemini-4-neon']);
  expect(providers()[0].models.map((entry: any) => entry.id)).toEqual(['gemini-4-neon']);

  // A request with nothing submitted is refused before agy is involved.
  await hooks.get('context')?.run({ sessionID: 'ses_1', messages: [typed, reminder] });
  const again = (await call()).stream;
  expect((await read(again)).at(-1)).toMatchObject({
    type: 'error',
    error: { message: expect.stringContaining('already sent') },
  });
  await hooks.get('context')?.run({ sessionID: 'ses_1', messages: [reminder] });
  await expect(call()).rejects.toThrow('nothing was sent');

  unload();
});

test('a deleted session loses its saved agy session', async () => {
  const { stored, deleted, unload } = await load({
    saved: { models: CATALOG, 'session/ses_9': { id: 'agy-9', cwd: '/work', sent: [] } },
  });

  deleted.push({ data: { sessionID: 'ses_9' } });
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(stored.has('session/ses_9')).toBe(false);
  unload();
});

test('answers titles locally, never retries, and makes unmatched requests ask', async () => {
  const { hooks, unload } = await load({ saved: { models: CATALOG } });

  const title: { messages: unknown[]; result?: string } = {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Fix the login bug' }] }],
  };
  await hooks.get('title')?.run(title);
  expect(title.result).toBe('Fix the login bug');

  const retry = { decision: { retry: true, delay: 0 } as { retry: boolean } };
  await hooks.get('retry')?.run(retry);
  expect(retry.decision).toEqual({ retry: false });

  const evaluate = async (action: string, effect: string) => {
    const event = { action, effect };
    await hooks.get('evaluate')?.run(event);
    return event.effect;
  };
  expect(await evaluate('agy', 'allow')).toBe('ask');
  expect(await evaluate('agy', 'deny')).toBe('deny');
  expect(await evaluate('shell', 'allow')).toBe('allow');
  unload();
});
