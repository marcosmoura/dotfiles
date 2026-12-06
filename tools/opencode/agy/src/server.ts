import { Model, Provider, type Plugin } from '@opencode/plugin';

import { spawnTransport } from './acp.js';
import { Bridge } from './bridge.js';
import { HEADERS, languageModel, type Prompts } from './model.js';
import { isCatalog, listModels, type CatalogModel } from './models.js';
import { PROMPT_MARK, typedPrompts, UNMATCHED_ACTION, type HostMessage } from './turn.js';

const PROVIDER = 'agy';
const MODELS_KEY = 'models';
const OFFERED_KEY = 'offered';
/** This plugin's version, which is how it identifies itself to agy. */
const VERSION = '0.1.0';
/** `agy models` is tried again a few times when it fails, then left alone. */
const LIST_ATTEMPTS = 3;
const LIST_RETRY = 10_000;

function modelInfo(model: CatalogModel): Model.Info {
  const providerID = Provider.ID.make(PROVIDER);
  return {
    ...Model.Info.default(providerID, Model.ID.make(model.id)),
    name: model.name,
    variants: model.efforts.map((effort) => ({ id: Model.VariantID.make(effort) })),
    // agy compacts its own context, so OpenCode is given a limit it will not
    // act on rather than each model's real one.
    limit: { context: 1_000_000, output: 0 },
  };
}

/**
 * A title for sessions whose title model is agy: the first line of the user's
 * message, which OpenCode's title request quotes inside `<message>` tags.
 */
export function titleOf(messages: readonly unknown[]): string | undefined {
  for (const message of messages) {
    const { role, content } = message as { role?: unknown; content?: unknown };
    if (role !== 'user' || !Array.isArray(content)) {
      continue;
    }
    for (const part of content as { type?: unknown; text?: unknown }[]) {
      if (part.type !== 'text' || typeof part.text !== 'string') {
        continue;
      }
      const quoted = /<message>([\s\S]*?)<\/message>/.exec(part.text)?.[1] ?? part.text;
      const line = quoted.trim().split('\n')[0]?.trim();
      if (line) {
        return line.length > 60 ? `${line.slice(0, 59)}…` : line;
      }
    }
  }
  return undefined;
}

export const serverPlugin: Plugin.Plugin = {
  id: 'opencode.agy',
  async setup(context) {
    // `command` is run as it is. It has to be the official `agy` binary.
    const command = typeof context.options.command === 'string' ? context.options.command : 'agy';
    // No other flag of `agy acp` is passed on: several of them (another
    // endpoint, another user agent, no permission prompts) would no longer be
    // the unmodified harness the terms allow.
    const args = context.options.sandbox === true ? ['acp', '--sandbox'] : ['acp'];
    const prompts: Prompts = new Map();

    // The catalog of the last start makes the provider available at once; the
    // fresh one replaces it when `agy models` answers. `offered` is what agy
    // listed for this client in a session, which can be less.
    const [savedModels, savedOffered] = await Promise.all([
      context.storage.get(MODELS_KEY),
      context.storage.get(OFFERED_KEY),
    ]);
    const source: { models: CatalogModel[]; offered: string[] | undefined } = {
      models: isCatalog(savedModels) ? savedModels : [],
      offered:
        Array.isArray(savedOffered) && savedOffered.every((id) => typeof id === 'string')
          ? (savedOffered as string[])
          : undefined,
    };

    const bridge = new Bridge({
      connect: () => spawnTransport(command, args),
      storage: context.storage,
      directory: async (sessionID) => (await context.session.get({ sessionID })).location.directory,
      askPermission: async (turn, checks, metadata) => {
        try {
          for (const check of checks) {
            await context.permission.assert({
              sessionID: turn.sessionID,
              agent: turn.agent,
              action: check.action,
              resources: check.resources,
              ...(check.save ? { save: check.save } : {}),
              metadata,
            });
          }
          return 'allow';
        } catch (error) {
          // A deny rule, or a rejection with feedback, lets the agent go on
          // without the action. A plain rejection ends the turn.
          return (error as { _tag?: unknown } | null)?._tag === 'Tool.Error' ? 'deny' : 'stop';
        }
      },
      offered: (models) => {
        if (models.join() === source.offered?.join()) {
          return;
        }
        source.offered = models;
        void context.storage
          .set(OFFERED_KEY, models)
          .then(() => context.provider.reload())
          .catch((error: unknown) => console.error('agy: could not update the model list:', error));
      },
      version: VERSION,
    });

    await context.provider.transform((editor) => {
      const models = source.models.filter((model) => source.offered?.includes(model.id) ?? true);
      if (models.length === 0) {
        return;
      }
      editor.add({
        info: {
          ...Provider.Info.empty(Provider.ID.make(PROVIDER)),
          name: 'Antigravity',
          activation: 'enabled',
          package: 'aisdk:opencode-agy',
        },
        models: models.map(modelInfo),
      });
    });
    let retry: ReturnType<typeof setTimeout> | undefined;
    const refresh = async (attempt = 1): Promise<void> => {
      try {
        source.models = await listModels(command);
        await context.storage.set(MODELS_KEY, source.models);
        await context.provider.reload();
      } catch (error) {
        console.error(`agy: could not list models with "${command} models":`, error);
        if (attempt < LIST_ATTEMPTS) {
          retry = setTimeout(() => void refresh(attempt + 1), LIST_RETRY);
          retry.unref?.();
        }
      }
    };
    const listed = refresh();
    // With nothing saved yet the provider would be missing until the list
    // arrives, so the first start waits for the first attempt.
    if (source.models.length === 0) {
      await listed;
    }

    // Marks what is submitted as a prompt. Messages that OpenCode or a plugin
    // adds by itself never pass through here, so they stay unmarked.
    await context.session.hook('prompt', (event) => {
      event.metadata = { ...event.metadata, [PROMPT_MARK]: true };
    });
    // Runs right before each agy request, with the conversation as stored.
    // Only marked messages become the prompt; without any, the model below
    // refuses the request.
    await context.session.hook(
      'context',
      (event) => {
        prompts.set(event.sessionID, typedPrompts(event.messages as readonly HostMessage[]));
      },
      { providerID: PROVIDER },
    );
    await context.aisdk.hook(
      'sdk',
      (event) => {
        event.sdk = { languageModel: (id: string) => languageModel(bridge, id, prompts) };
      },
      { providerID: PROVIDER },
    );
    // A language model call carries no session; these headers tell the model
    // above which OpenCode session, agent and thinking level it serves.
    await context.session.hook(
      'model.request',
      (event) => {
        event.headers[HEADERS.session] = event.sessionID;
        event.headers[HEADERS.kind] = event.kind;
        event.headers[HEADERS.agent] = event.agent;
        if (event.model.variant) {
          event.headers[HEADERS.effort] = event.model.variant;
        }
      },
      { providerID: PROVIDER },
    );
    await context.session.hook(
      'title',
      (event) => {
        event.result = titleOf(event.messages) ?? 'Antigravity session';
      },
      { providerID: PROVIDER },
    );
    // A failed turn may already have edited files or run commands, so sending
    // the same prompt again is never safe.
    await context.session.hook(
      'retry',
      (event) => {
        event.decision = { retry: false };
      },
      { providerID: PROVIDER },
    );
    // OpenCode allows every action by default. A request that could not be
    // matched against the user's rules must be decided by the user instead.
    await context.permission.hook('evaluate', (event) => {
      if (event.action === UNMATCHED_ACTION && event.effect === 'allow') {
        event.effect = 'ask';
      }
    });

    // A deleted session takes its agy server and its saved mapping with it.
    const events = new AbortController();
    void (async () => {
      try {
        const deleted = context.event.subscribe({
          types: ['session.deleted'],
          signal: events.signal,
        });
        for await (const event of deleted) {
          prompts.delete(event.data.sessionID);
          await bridge.forget(event.data.sessionID);
        }
      } catch (error) {
        if (!events.signal.aborted) {
          console.error('agy: stopped watching for deleted sessions:', error);
        }
      }
    })();

    return () => {
      clearTimeout(retry);
      events.abort();
      bridge.close();
    };
  },
};
