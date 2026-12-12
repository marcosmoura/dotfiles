// The output speed of the session's latest answer, in tokens per second: as OpenCode's own answer
// footer measures it once the answer has streamed, and estimated while it streams.

/** The fields of a session message this reads. */
export interface SpeedMessage {
  id: string;
  type: string;
  time: { created: number; firstToken?: number; streamed?: number; completed?: number };
  tokens?: { output: number; reasoning: number };
  content?: ReadonlyArray<{ type?: string; text?: string }>;
}

/** How many of the latest answers are looked at for one with a speed. */
const LOOK_BACK = 50;

/**
 * Where the turn holding `messages[end - 1]` starts, as OpenCode's `SessionTurn` finds it: the
 * first prompt after the previous idle marker, or the nearest prompt in sessions without them.
 */
function inputIndex(messages: readonly SpeedMessage[], end: number, legacy: boolean): number {
  let input = -1;
  for (let index = end - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.type === 'idle') {
      return input;
    }
    if (message.type !== 'user' && message.type !== 'synthetic') {
      continue;
    }
    if (legacy) {
      return index;
    }
    input = index;
  }
  return input;
}

/**
 * OpenCode's `SessionTurn.tokensPerSecond` (v2.5.0): output and reasoning tokens over the time each
 * step of the turn streamed, from its first token; undefined until every step up to `index` has
 * streamed.
 */
export function turnSpeed(
  messages: readonly SpeedMessage[],
  index: number,
  legacy: boolean,
): number | undefined {
  const start = inputIndex(messages, index + 1, legacy);
  const steps = messages.slice(start + 1, index + 1).filter((m) => m.type === 'assistant');
  let output = 0;
  let total = 0;
  for (const step of steps) {
    if (step.time.streamed === undefined) {
      return undefined;
    }
    total += Math.max(0, step.time.streamed - (step.time.firstToken ?? step.time.created));
    output += (step.tokens?.output ?? 0) + (step.tokens?.reasoning ?? 0);
  }
  return steps.length > 0 && output > 0 && total > 0 ? output / (total / 1000) : undefined;
}

/**
 * An answer still streaming: its text and reasoning so far, at about 4 characters a token, over the
 * time since its first token. Undefined before the first token.
 */
export function streamingSpeed(message: SpeedMessage, now: number): number | undefined {
  const first = message.time.firstToken;
  if (first === undefined || message.time.streamed !== undefined || now <= first) {
    return undefined;
  }
  const characters = (message.content ?? []).reduce(
    (sum, part) =>
      sum + (part.type === 'text' || part.type === 'reasoning' ? (part.text ?? '').length : 0),
    0,
  );
  return characters > 0 ? characters / 4 / ((now - first) / 1000) : undefined;
}

/**
 * The speed of the session's latest answer: estimated while it streams, then as its footer shows
 * it. Between the steps of a turn, the turn's speed so far.
 */
export function latestSpeed(messages: readonly SpeedMessage[], now: number): number | undefined {
  const sorted = [...messages].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const legacy = !sorted.some((m) => m.type === 'idle');
  let looked = 0;
  for (let index = sorted.length - 1; index >= 0 && looked < LOOK_BACK; index -= 1) {
    const message = sorted[index]!;
    if (message.type !== 'assistant') {
      continue;
    }
    if (looked === 0) {
      const live = streamingSpeed(message, now);
      if (live !== undefined) {
        return live;
      }
    }
    looked += 1;
    const speed = turnSpeed(sorted, index, legacy);
    if (speed !== undefined) {
      return speed;
    }
  }
  return undefined;
}

/** `144.3 tok/s`, as the answer footer writes it. */
export const formatSpeed = (speed: number) => `${speed.toFixed(1)} tok/s`;
