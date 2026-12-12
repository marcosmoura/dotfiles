import { shorten } from '@dotfiles/opencode-extras-core/text';
// A sidebar section with a rail of the session's prompts, as prompt-rail draws one for Claude Code:
// a thick tick marks the prompt being read, a click on one scrolls the transcript to it, and the
// prompts waiting for the running turn follow the sent ones. Opened, the rail is a window of the
// prompts around the one being read; closed, it is that one alone.
import type { Plugin } from '@opencode/plugin/tui';
import { usePlugin } from '@opencode/plugin/tui';
import { createMemo, createRoot, createSignal, For, Show, type Accessor } from 'solid-js';

import {
  directionOf,
  isAtTop,
  promptsOf,
  queuedOf,
  readingOf,
  scrollToTop,
  shownMessages,
  transcriptOf,
  windowOf,
  type Node,
  type PendingItem,
  type Prompt,
  type PromptMessage,
  type Queued,
  type Transcript,
} from './prompts.js';

/** The rows of the opened rail: a window that keeps the prompt being read in it. */
const MAX_PROMPTS = 8;
/** A jump ends after this many frames, wherever it got to. */
const MAX_STEPS = 600;
/** Frames without change after which the host's last step counts as done. */
const STILL_FRAMES = 3;
/** Frames after a jump in which the view may still settle without unpinning its prompt. */
const PIN_FRAMES = 3;
/** The tick and the space after it. */
const TICK_W = 2;

/** What the rail shows of a session. */
interface RailData {
  messages: PromptMessage[];
  prompts: Prompt[];
  queued: Queued[];
}

interface Jump {
  id: string;
  sessionID: string;
  steps: number;
  /** The view and the rows mounted, to tell when they stop changing. */
  mark: string;
  still: number;
  asked: number;
  /** The view when the host was last asked for a step, to tell a step that moved nothing. */
  askedAt: string;
}

interface Rail {
  data: (sessionID: string) => RailData;
  reading: () => string | undefined;
  /** Whether the rail stopped following the transcript: its prompts can no longer be gone to. */
  stopped: () => boolean;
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
  const data = () => props.rail.data(props.sessionID);
  const prompts = () => data().prompts;
  const byID = createMemo(() => new Map(prompts().map((p) => [p.id, p])));
  const range = createMemo((): [number, number] => {
    const all = prompts();
    const read = all.findIndex((p) => p.id === props.rail.reading());
    // Nothing read yet (or the rail stopped following the transcript): the newest prompt.
    const at = read >= 0 ? read : all.length - 1;
    return props.open() ? windowOf(all.length, Math.max(0, at), MAX_PROMPTS) : [at, at + 1];
  });
  // By ID, so a row keeps its prompt (and its hover) while the window moves.
  const shown = createMemo(() =>
    prompts()
      .slice(...range())
      .map((p) => p.id),
  );
  const earlier = () => (props.open() ? range()[0] : 0);
  const later = () => (props.open() ? prompts().length - range()[1] : 0);
  const queued = () => data().queued;

  const [width, setWidth] = createSignal(0);
  const fit = (text: string) => shorten(text, Math.max(4, width() - TICK_W));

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
          <Show when={queued().length > 0}>
            <span style={{ fg: theme.text.muted }}>{` · ${queued().length} queued`}</span>
          </Show>
        </text>
      </box>
      <Show when={props.open() && prompts().length === 0 && queued().length === 0}>
        <text fg={theme.text.muted}>no prompts yet</text>
      </Show>
      <Show when={earlier() > 0}>
        <text fg={theme.text.muted}>{`+${earlier()} earlier`}</text>
      </Show>
      <For each={shown()}>
        {(id) => {
          const prompt = () => byID().get(id);
          const reading = () => id === props.rail.reading();
          // Shaded under the pointer, as the host's own pressable rows are, while a click works.
          const [hover, setHover] = createSignal(false);
          return (
            <box
              backgroundColor={
                hover() && !props.rail.stopped() ? theme.background.raised.high : undefined
              }
              onMouseOver={() => setHover(true)}
              onMouseOut={() => setHover(false)}
              onMouseUp={() => props.rail.jump(id)}
            >
              <text fg={reading() ? theme.text.base : theme.text.muted} wrapMode="none">
                {reading() ? (
                  <b>{`━ ${fit(prompt()?.text ?? '')}`}</b>
                ) : (
                  `─ ${fit(prompt()?.text ?? '')}`
                )}
              </text>
            </box>
          );
        }}
      </For>
      <Show when={later() > 0}>
        <text fg={theme.text.muted}>{`+${later()} later`}</text>
      </Show>
      {/* Waiting for the running turn: not in the transcript yet, so nothing to go to. */}
      <Show when={props.open()}>
        <For each={queued()}>
          {(item) => <text fg={theme.text.faint} wrapMode="none">{`◌ ${fit(item.text)}`}</text>}
        </For>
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
  // The prompt a jump went to keeps the tick while the view stays where the jump left it, though
  // a later prompt may show in the top half: it is the one the reader asked for.
  let pinned: { id: string; sessionID: string; top: number | undefined; grace: number } | undefined;
  const [failed, setFailed] = createSignal(false);

  // What the rail shows of a session, worked out once per change of its messages or its queue and
  // shared by the section and the frame hook.
  // One session at a time, as the sidebar shows one: asking for another drops the last one's.
  let current: { sessionID: string; memo: Accessor<RailData>; dispose: () => void } | undefined;
  const data = (sessionID: string): RailData => {
    if (current?.sessionID !== sessionID) {
      current?.dispose();
      current = createRoot((dispose) => ({
        sessionID,
        dispose,
        memo: createMemo((): RailData => {
          const session = context.data.session.get(sessionID) as
            | { revert?: { messageID?: string } }
            | undefined;
          const items = context.data.session.pending.list(sessionID) as PendingItem[];
          const messages = shownMessages(
            context.data.session.message.list(sessionID) as PromptMessage[],
            session?.revert?.messageID,
            items,
          );
          const prompts = promptsOf(messages);
          return { messages, prompts, queued: queuedOf(items, prompts) };
        }),
      }));
    }
    return current.memo();
  };
  const disposeData = () => current?.dispose();

  const root = () => context.renderer.root as unknown as Node;
  // The last frame's transcript and what it was read from, so an unchanged frame costs no walk.
  let last: { key: string; scroll: Transcript['scroll'] } | undefined;
  const keyOf = (sessionID: string, rail: RailData, scroll: Transcript['scroll']) =>
    [
      sessionID,
      rail.messages.length,
      rail.messages.at(-1)?.id,
      scroll.scrollTop,
      scroll.scrollHeight,
      scroll.viewport.height,
      scroll.viewport.y,
    ].join('|');

  // Scrolls a mounted prompt's row to the top. At the bottom the host keeps the view on the newest
  // row; a scroll that moves leaves that, as the host's own jump does, and the host follows again
  // once the reader is back at the bottom. One that cannot move leaves it alone, as no scroll
  // event would tell the host to take it up again.
  const bringToTop = (transcript: Transcript, id: string) => {
    const { scroll } = transcript;
    const row = transcript.rows.find((r) => r.node.id === id);
    if (!row) {
      return false;
    }
    const end = (scroll.scrollHeight ?? Number.POSITIVE_INFINITY) - scroll.viewport.height;
    const target = Math.max(0, Math.min(end, scroll.scrollTop + row.node.y - scroll.viewport.y));
    if (scroll.stickyScroll && Math.abs(target - scroll.scrollTop) >= 1) {
      scroll.stickyScroll = false;
    }
    return scrollToTop(transcript, id);
  };

  // Ends a jump; one that got to its prompt (`reached`, or by the last plain scroll) pins it.
  const endJump = (jump: Jump, transcript: Transcript, how: 'reached' | 'scroll' | 'missed') => {
    const reached = how === 'reached' || (how === 'scroll' && bringToTop(transcript, jump.id));
    pending = undefined;
    if (reached) {
      pinned = { id: jump.id, sessionID: jump.sessionID, top: undefined, grace: PIN_FRAMES };
    }
  };

  // One frame of a jump. A prompt whose row is mounted is scrolled to at once. Otherwise the jump
  // takes the host's own steps to the previous or next prompt, one at a time, each once the last
  // one has settled: a step mounts every row first, and the host then knows the prompt the reader
  // is at, as its own keys would leave it. The jump ends at the prompt, with a plain scroll when a
  // step moves nothing or the host cannot be asked, or without one when the reader scrolls away
  // meanwhile. Every row stays mounted until the host trims them again, as after its own keys,
  // and the message times walk them all on each frame till then.
  const followJump = (jump: Jump, transcript: Transcript, rail: RailData) => {
    const { scroll, rows } = transcript;
    jump.steps += 1;
    const mark = `${scroll.scrollTop}|${rows.length}|${rows[0]?.owner}|${rows.at(-1)?.owner}`;
    jump.still = mark === jump.mark ? jump.still + 1 : 0;
    jump.mark = mark;
    if (jump.asked > 0 && jump.still < STILL_FRAMES && jump.steps < MAX_STEPS) {
      context.renderer.requestRender();
      return;
    }
    if (isAtTop(transcript, jump.id)) {
      endJump(jump, transcript, 'reached');
      return;
    }
    // The host's step leaves a prompt at the top; another view means the reader scrolled.
    if (jump.asked > 0 && mark !== jump.askedAt) {
      const ids = new Set(rail.prompts.map((p) => p.id));
      if (!transcript.rows.some((r) => ids.has(r.node.id ?? '') && isAtTop(transcript, r.owner))) {
        pending = undefined;
        return;
      }
    }
    if (bringToTop(transcript, jump.id)) {
      endJump(jump, transcript, 'reached');
      return;
    }
    const way = directionOf(transcript, rail.messages, rail.prompts, jump.id);
    // No way to go, a step that moved nothing (the host is at its last prompt), or too long.
    if (!way || (jump.asked > 0 && mark === jump.askedAt) || jump.steps >= MAX_STEPS) {
      endJump(jump, transcript, 'scroll');
      return;
    }
    try {
      context.keymap.dispatch(
        way === 'up' ? 'session.message.user.previous' : 'session.message.user.next',
      );
    } catch {
      // The command is gone or cannot run now: only this jump ends.
      endJump(jump, transcript, 'scroll');
      return;
    }
    jump.asked += 1;
    jump.askedAt = mark;
    jump.still = 0;
    context.renderer.requestRender();
  };

  const onFrame = async () => {
    if (failed()) {
      return;
    }
    try {
      const route = context.ui.router.current();
      if (route.type !== 'session') {
        pending = undefined;
        return;
      }
      // A jump or a pin belongs to the session it was made in.
      if (pending && pending.sessionID !== route.sessionID) {
        pending = undefined;
      }
      if (pinned && pinned.sessionID !== route.sessionID) {
        pinned = undefined;
      }
      const rail = data(route.sessionID);
      const settling = pending !== undefined || (pinned !== undefined && pinned.grace > 0);
      if (
        !settling &&
        last &&
        !last.scroll.isDestroyed &&
        last.key === keyOf(route.sessionID, rail, last.scroll)
      ) {
        return;
      }
      const transcript = transcriptOf(root(), rail.messages);
      if (!transcript) {
        last = undefined;
        return;
      }
      if (pending) {
        followJump(pending, transcript, rail);
      }
      let next = readingOf(transcript, rail.messages, rail.prompts);
      if (pinned && !pending) {
        // The view settles over a few frames after the jump; from then on any scroll unpins.
        if (pinned.grace > 0) {
          pinned.grace -= 1;
          pinned.top = transcript.scroll.scrollTop;
        } else if (transcript.scroll.scrollTop !== pinned.top) {
          pinned = undefined;
        }
        next = pinned?.id ?? next;
      }
      last = { key: keyOf(route.sessionID, rail, transcript.scroll), scroll: transcript.scroll };
      if (next !== reading()) {
        setReading(next);
      }
    } catch (error) {
      // The render tree is not public API: when a host update changes it, stop instead of
      // failing on every frame.
      setFailed(true);
      // Nothing is followed any more: no prompt is marked, rather than a stale one.
      setReading(undefined);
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
    data,
    reading,
    stopped: failed,
    jump: (id) => {
      const route = context.ui.router.current();
      // Stopped following the transcript: nothing would carry a jump out.
      if (failed() || route.type !== 'session') {
        return;
      }
      pinned = undefined;
      pending = {
        id,
        sessionID: route.sessionID,
        steps: 0,
        mark: '',
        still: 0,
        asked: 0,
        askedAt: '',
      };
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
    disposeData();
  };
}
