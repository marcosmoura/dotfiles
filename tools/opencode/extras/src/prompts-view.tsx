// A sidebar section with a rail of the session's prompts, as prompt-rail draws one for Claude Code:
// a thick tick marks the prompt being read, a click on one scrolls the transcript to it. Opened, the
// rail is a window of the prompts around the one being read; closed, it is that one alone.
import type { Plugin } from '@opencode/plugin/tui';
import { usePlugin } from '@opencode/plugin/tui';
import { createMemo, createSignal, Index, Show } from 'solid-js';

import {
  directionOf,
  isAtTop,
  promptsOf,
  readingOf,
  scrollToTop,
  transcriptOf,
  windowOf,
  type Node,
  type PromptMessage,
  type Transcript,
} from './prompts.js';
import { shorten } from './timeline.js';

/** The rows of the opened rail: a window that keeps the prompt being read in it. */
const MAX_PROMPTS = 8;
/** A jump ends after this many frames, wherever it got to. */
const MAX_STEPS = 600;
/** Frames without change after which the host's last step counts as done. */
const STILL_FRAMES = 3;

interface Jump {
  id: string;
  steps: number;
  /** The view and the rows mounted, to tell when they stop changing. */
  mark: string;
  still: number;
  asked: number;
  /** The view when the host was last asked for a step, to tell a step that moved nothing. */
  askedAt: string;
  /** Whether the view followed the newest row when the jump started. */
  sticky: boolean | undefined;
}

/** The tick and the space after it. */
const TICK_W = 2;

interface Rail {
  reading: () => string | undefined;
  jump: (id: string) => void;
}

function Prompts(props: {
  sessionID: string;
  rail: Rail;
  open: () => boolean;
  toggle: () => void;
}) {
  const context = usePlugin();
  const theme = context.theme;
  const prompts = createMemo(() =>
    promptsOf(context.data.session.message.list(props.sessionID) as PromptMessage[]),
  );
  const readAt = () => prompts().findIndex((p) => p.id === props.rail.reading());
  const range = createMemo((): [number, number] => {
    const at = readAt();
    return props.open()
      ? windowOf(prompts().length, Math.max(0, at), MAX_PROMPTS)
      : [Math.max(0, at), at + 1];
  });
  const shown = createMemo(() => prompts().slice(...range()));
  const earlier = () => (props.open() ? range()[0] : 0);
  const later = () => (props.open() ? prompts().length - range()[1] : 0);

  const [width, setWidth] = createSignal(0);

  return (
    <box
      flexDirection="column"
      onSizeChange={function () {
        // Set after the layout pass, as the host's own prompt footer does.
        const w = this.width;
        queueMicrotask(() => setWidth(w));
      }}
    >
      {/* Drawn like the host's own sidebar headers (Todo, MCP). */}
      <box flexDirection="row" gap={1} onMouseDown={() => props.toggle()}>
        <text fg={theme.text.base}>{props.open() ? '▼' : '▶'}</text>
        <text fg={theme.text.base}>
          <b>Prompts</b>
          <span style={{ fg: theme.text.muted }}>{` ${prompts().length}`}</span>
        </text>
      </box>
      <Show when={props.open() && prompts().length === 0}>
        <text fg={theme.text.muted}>no prompts yet</text>
      </Show>
      <Show when={earlier() > 0}>
        <text fg={theme.text.muted}>{`+${earlier()} earlier`}</text>
      </Show>
      <Index each={shown()}>
        {(prompt) => {
          const reading = () => prompt().id === props.rail.reading();
          // Shaded under the pointer, as the host's own pressable rows are.
          const [hover, setHover] = createSignal(false);
          return (
            <box
              backgroundColor={hover() ? theme.background.raised.high : undefined}
              onMouseOver={() => setHover(true)}
              onMouseOut={() => setHover(false)}
              onMouseUp={() => props.rail.jump(prompt().id)}
            >
              <text fg={reading() ? theme.text.base : theme.text.muted} wrapMode="none">
                {reading() ? (
                  <b>{`━ ${shorten(prompt().text, Math.max(4, width() - TICK_W))}`}</b>
                ) : (
                  `─ ${shorten(prompt().text, Math.max(4, width() - TICK_W))}`
                )}
              </text>
            </box>
          );
        }}
      </Index>
      <Show when={later() > 0}>
        <text fg={theme.text.muted}>{`+${later()} later`}</text>
      </Show>
    </box>
  );
}

/**
 * Adds the Prompts section to the sidebar, and follows the transcript after every drawn frame: which
 * prompt is being read, and a jump under way. Returns its unregister.
 */
export function registerPromptsSidebar(context: Plugin.Context): () => void {
  const [reading, setReading] = createSignal<string | undefined>();
  let pending: Jump | undefined;
  let failed = false;

  const root = () => context.renderer.root as unknown as Node;

  const endJump = (jump: Jump, transcript: Transcript, scroll = false) => {
    if (scroll) {
      scrollToTop(transcript, jump.id);
    }
    // A jump that left the view at the bottom gives it back to the newest row, as the host does
    // when the reader scrolls back down.
    const view = transcript.scroll;
    const bottom = (view.scrollHeight ?? Number.POSITIVE_INFINITY) - view.viewport.height;
    if (jump.sticky && view.scrollTop >= bottom - 1) {
      view.stickyScroll = true;
    }
    pending = undefined;
  };

  // One frame of a jump. It takes the host's own steps to the previous or next prompt, one at a
  // time, each once the last one has settled: a step mounts every row first, and the host then
  // knows the prompt the reader is at, as its own keys would leave it. The jump ends at the prompt,
  // or with a plain scroll to it when a step moves nothing or the host cannot be asked. Every row
  // then stays mounted until the host trims them again, as after its own keys, and the message
  // times walk them all on each frame till then.
  const followJump = (jump: Jump, transcript: Transcript, messages: PromptMessage[]) => {
    const { scroll, rows } = transcript;
    jump.steps += 1;
    if (jump.sticky === undefined) {
      jump.sticky = scroll.stickyScroll ?? false;
    }
    // At the bottom the host keeps the view stuck to the newest row; a jump leaves it, as the
    // host's own does.
    if (scroll.stickyScroll) {
      scroll.stickyScroll = false;
    }
    const mark = `${scroll.scrollTop}|${rows.length}|${rows[0]?.owner}|${rows.at(-1)?.owner}`;
    jump.still = mark === jump.mark ? jump.still + 1 : 0;
    jump.mark = mark;
    if (jump.asked > 0 && jump.still < STILL_FRAMES && jump.steps < MAX_STEPS) {
      context.renderer.requestRender();
      return;
    }
    if (isAtTop(transcript, jump.id)) {
      endJump(jump, transcript);
      return;
    }
    const prompts = promptsOf(messages);
    const way = directionOf(transcript, messages, prompts, jump.id);
    // No way to go, a step that moved nothing (the host is at its last prompt), or too long.
    if (!way || (jump.asked > 0 && mark === jump.askedAt) || jump.steps >= MAX_STEPS) {
      endJump(jump, transcript, true);
      return;
    }
    try {
      context.keymap.dispatch(
        way === 'up' ? 'session.message.user.previous' : 'session.message.user.next',
      );
    } catch {
      // The command is gone or cannot run now: only this jump ends.
      endJump(jump, transcript, true);
      return;
    }
    jump.asked += 1;
    jump.askedAt = mark;
    jump.still = 0;
    context.renderer.requestRender();
  };

  const onFrame = async () => {
    if (failed) {
      return;
    }
    try {
      const route = context.ui.router.current();
      if (route.type !== 'session') {
        pending = undefined;
        return;
      }
      const messages = context.data.session.message.list(route.sessionID) as PromptMessage[];
      const transcript = transcriptOf(root(), messages);
      if (!transcript) {
        return;
      }
      if (pending) {
        followJump(pending, transcript, messages);
      }
      const next = readingOf(transcript, messages, promptsOf(messages));
      if (next !== reading()) {
        setReading(next);
      }
    } catch (error) {
      // The render tree is not public API: when a host update changes it, stop instead of
      // failing on every frame.
      failed = true;
      context.ui.toast.show({
        message: `The prompt rail stopped following the transcript: ${
          error instanceof Error ? error.message : String(error)
        }`,
        variant: 'warning',
      });
    }
  };
  context.renderer.setFrameCallback(onFrame);

  const rail: Rail = {
    reading,
    jump: (id) => {
      pending = { id, steps: 0, mark: '', still: 0, asked: 0, askedAt: '', sticky: undefined };
      context.renderer.requestRender();
    },
  };
  // Open/closed survives restarts, like the host's own sidebar sections.
  const [state, updateState] = context.storage.store('prompts', { initial: { open: true } });
  const unregister = context.ui.slot({
    append: 'sidebar.content',
    render: (props) => (
      <Prompts
        sessionID={props.sessionID}
        rail={rail}
        open={() => state.open}
        toggle={() => void updateState((draft) => void (draft.open = !draft.open))}
      />
    ),
  });

  return () => {
    context.renderer.removeFrameCallback(onFrame);
    unregister();
  };
}
