// The AI SDK language model OpenCode calls for the `agy` provider. One call is
// one whole agy turn: agy plans, runs its own tools and answers, and the
// stream reports what it did.
import type { LanguageModelV3, LanguageModelV3StreamPart } from '@ai-sdk/provider';

import type { Bridge } from './bridge.js';
import type { TypedPrompt } from './turn.js';

/** Request headers the plugin's `model.request` hook sets for every call. */
export const HEADERS = {
  session: 'x-agy-session',
  kind: 'x-agy-kind',
  agent: 'x-agy-agent',
  effort: 'x-agy-effort',
} as const;

/**
 * Antigravity's terms allow running the unmodified harness behind another UI,
 * and forbid using it as a raw model for someone else's requests. Titles,
 * summaries and one-off generations are that second kind, so they are refused.
 */
const NOT_A_TURN =
  'Antigravity only runs whole agent turns here. Pick a model from another provider for titles, compaction and one-off generation.';

/** Why a request whose newest message was not submitted as a prompt is refused. */
const NOT_SUBMITTED =
  'Antigravity only receives prompts submitted to the session. This request came from something else (an automatic message, or a turn that continued by itself), so nothing was sent.';

/**
 * The submitted prompts of the request about to be made, per OpenCode session.
 * The plugin's `context` hook fills it from the stored conversation right
 * before each call; the call takes it out. What the language model call itself
 * carries is not used, since other plugins may have rewritten it by then.
 */
export type Prompts = Map<string, TypedPrompt[]>;

export function languageModel(bridge: Bridge, modelId: string, prompts: Prompts): LanguageModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'agy',
    modelId,
    supportedUrls: {},
    doGenerate() {
      return Promise.reject(new Error(NOT_A_TURN));
    },
    async doStream(options) {
      const headers = options.headers ?? {};
      const sessionID = headers[HEADERS.session];
      if (!sessionID || headers[HEADERS.kind] !== 'primary') {
        throw new Error(NOT_A_TURN);
      }
      const submitted = prompts.get(sessionID);
      prompts.delete(sessionID);
      if (!submitted?.length) {
        throw new Error(NOT_SUBMITTED);
      }
      const abort = new AbortController();
      const stop = () => abort.abort();
      options.abortSignal?.addEventListener('abort', stop, { once: true });
      if (options.abortSignal?.aborted) {
        stop();
      }
      let open = true;
      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          const emit = (part: LanguageModelV3StreamPart) => {
            if (open) {
              controller.enqueue(part);
            }
          };
          emit({ type: 'stream-start', warnings: [] });
          bridge
            .run({
              sessionID,
              prompts: submitted,
              agent: headers[HEADERS.agent],
              model: modelId,
              effort: headers[HEADERS.effort],
              signal: abort.signal,
              emit,
            })
            .catch((error: unknown) => emit({ type: 'error', error }))
            .finally(() => {
              options.abortSignal?.removeEventListener('abort', stop);
              if (open) {
                open = false;
                controller.close();
              }
            });
        },
        cancel() {
          open = false;
          stop();
        },
      });
      return { stream };
    },
  };
}
