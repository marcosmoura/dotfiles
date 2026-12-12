import { shorten } from '@dotfiles/opencode-extras-core/text';
// A sidebar section listing the subagents of the session, three lines each: its status, number,
// title and clock; its agent, model and variant, with how full its context is at the line's end;
// its run on the time axis the listed subagents share. Every running subagent is listed first, by
// start time; after a blank line come the finished ones, newest first, as many as keep the list at
// five until "N more…" is clicked. A click on a subagent opens its session.
import { usePlugin, type Plugin } from '@opencode/plugin/tui';
import type { RGBA } from '@opentui/core';
import {
  createEffect,
  createMemo,
  createSignal,
  Index,
  onCleanup,
  Show,
  untrack,
  type JSX,
} from 'solid-js';

import {
  axisEnd,
  contextOf,
  endOf,
  fmtClock,
  fmtTokens,
  arrange,
  lanes,
  prettyModel,
  statusOf,
  treeOrder,
  type Status,
} from './timeline.js';

/** Room for a clock up to `9:59:59`. */
const CLOCK = 7;
/** The glyph column: the glyph and a space. */
const GLYPH_W = 2;
const GLYPH: Record<Exclude<Status, 'running'>, string> = { done: '✓', failed: '✕', stopped: '■' };
/** A running subagent's glyph spins through these. */
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const SPIN_MS = 80;
/**
 * How many subagents the root spawned are listed, with theirs, before "N more…". Running ones are
 * always listed, even past it.
 */
const SHOWN = 5;

type Context = ReturnType<typeof usePlugin>;
type SessionInfo = NonNullable<ReturnType<Context['data']['session']['get']>>;
/** The store accepts `children`, which the plugin's `Data` type leaves out. */
type SyncWithChildren = (sessionID: string, options?: { children?: boolean }) => Promise<void>;

interface Agent {
  id: string;
  depth: number;
  label: string;
  status: Status;
  start: number;
  end: number | null;
  meta: string;
  context: number | null;
}

function Subagents(props: { sessionID: string; open: () => boolean; toggle: () => void }) {
  const context = usePlugin();
  const theme = context.theme;
  // The theme's primary hue (blue in catppuccin). Which step of the scale holds the theme's own
  // colour varies by theme (catppuccin's is 400, the rest are tints), so take the most saturated.
  const blue = () => vivid(theme.hue.interactive);
  // Shaded under the pointer, as the host's own pressable rows are.
  const hoverBg = (on: boolean) => (on ? theme.background.raised.high : undefined);
  const tone = (status: Status) =>
    status === 'running'
      ? blue()
      : status === 'done'
        ? theme.text.feedback.success.base
        : status === 'failed'
          ? theme.text.feedback.error.base
          : theme.text.muted;

  const root = createMemo(() => context.data.session.root(props.sessionID));

  // The host loads only the session it opens and that one's children. Opened on a subagent, the
  // store stops at it as the root: load its parent, which moves root() up a level, until the real
  // root, whose children are then loaded. Repeated syncs of one key are deduplicated.
  createEffect(() => {
    const id = root();
    const parent = context.data.session.get(id)?.parentID;
    const sync = context.data.session.sync as SyncWithChildren;
    untrack(() => (parent ? sync(parent) : sync(id, { children: true })).catch(() => {}));
  });

  // Subagents in spawn order, each followed by the ones it spawned.
  const children = createMemo(() => {
    const id = root();
    const sessions = context.data.session
      .family(id)
      .filter((s) => s !== id)
      .map((s) => context.data.session.get(s))
      .filter((s): s is SessionInfo => s !== undefined);
    return treeOrder(sessions, id);
  });

  // A subagent's messages carry its context size, and its model's name comes from its location's
  // model list: load each once, events keep them current. Both syncs are deduplicated.
  createEffect(() => {
    const list = children();
    untrack(() => {
      const dirs = new Set<string>();
      for (const { session } of list) {
        context.data.session.message.sync(session.id).catch(() => {});
        dirs.add(session.location.directory);
      }
      for (const directory of dirs) {
        context.data.location.model.sync({ directory }).catch(() => {});
      }
    });
  });

  const modelName = (session: SessionInfo) => {
    const ref = session.model;
    if (!ref) {
      return '';
    }
    const info = (context.data.location.model.list(session.location) ?? []).find(
      (m) => m.providerID === ref.providerID && (m.modelID === ref.id || m.id === ref.id),
    );
    return prettyModel(ref.id, info?.name);
  };

  // Numbered in spawn order, so the newest has the highest number.
  const agents = createMemo((): Agent[] => {
    let top = 0;
    return children().map(({ session: s, depth }) => {
      const status = statusOf(s, context.data.session.status(s.id) === 'running');
      const title = s.title ?? s.agent ?? 'subagent';
      return {
        id: s.id,
        depth,
        label: depth === 0 ? `${++top}: ${title}` : `${'  '.repeat(depth - 1)}↳ ${title}`,
        status,
        // A resumed subagent's lane and clock show its latest run, not the idle time before it.
        start: s.time.busy ?? s.time.created,
        end: endOf(s, status),
        meta: [s.agent, modelName(s), s.model?.variant].filter(Boolean).join(' · '),
        context: contextOf(context.data.session.message.list(s.id)),
      };
    });
  });

  const [all, setAll] = createSignal(false);
  const split = createMemo(() => arrange(agents()));
  const room = () => Math.max(0, SHOWN - split().running.length);
  const running = createMemo(() => split().running.flat());
  const finished = createMemo(() => (all() ? split().rest : split().rest.slice(0, room())).flat());
  const hidden = () => Math.max(0, split().rest.length - room());

  // The clocks and the timeline's right edge move only while something runs; at rest the axis
  // ends where the last listed subagent did, so a finished timeline holds still.
  const [now, setNow] = createSignal(Date.now());
  const [spin, setSpin] = createSignal(0);
  const anyRunning = createMemo(() => agents().some((a) => a.status === 'running'));
  createEffect(() => {
    if (!anyRunning()) {
      return;
    }
    setNow(Date.now());
    const clock = setInterval(() => setNow(Date.now()), 1000);
    const spinner = setInterval(() => setSpin((i) => (i + 1) % SPINNER.length), SPIN_MS);
    onCleanup(() => {
      clearInterval(clock);
      clearInterval(spinner);
    });
  });
  const glyph = (status: Status) => (status === 'running' ? SPINNER[spin()] : GLYPH[status]);

  // The title takes the row up to the clock; the lane takes the whole row past the glyph column.
  const [width, setWidth] = createSignal(0);
  const labelW = () => Math.max(0, width() - GLYPH_W - CLOCK - 1);
  const laneW = () => Math.max(0, width() - GLYPH_W);
  const geometry = createMemo(() => {
    const list = [...running(), ...finished()];
    return lanes(list, anyRunning() ? now() : axisEnd(list), laneW());
  });
  const noLane = { before: 0, bar: 0, after: 0 };

  const entry = (a: () => Agent, lane: () => { before: number; bar: number; after: number }) => {
    const clock = () => fmtClock((a().end ?? now()) - a().start);
    const [hover, setHover] = createSignal(false);
    return (
      <box
        flexDirection="column"
        backgroundColor={hoverBg(hover())}
        onMouseOver={() => setHover(true)}
        onMouseOut={() => setHover(false)}
        onMouseUp={() => context.ui.router.navigate({ type: 'session', sessionID: a().id })}
      >
        <box flexDirection="row">
          <text fg={tone(a().status)} width={GLYPH_W} flexShrink={0}>
            {glyph(a().status)}
          </text>
          <text fg={theme.text.base} flexGrow={1} flexShrink={1} minWidth={0} wrapMode="none">
            {shorten(a().label, labelW())}
          </text>
          <box width={CLOCK + 1} flexShrink={0} flexDirection="row" justifyContent="flex-end">
            <text fg={theme.text.muted}>{clock()}</text>
          </box>
        </box>
        <box flexDirection="row" paddingLeft={GLYPH_W}>
          <text
            fg={theme.text.muted}
            flexGrow={1}
            flexShrink={1}
            minWidth={0}
            wrapMode="none"
            truncate
          >
            {a().meta}
          </text>
          <Show when={a().context !== null}>
            <text fg={theme.text.muted} flexShrink={0} marginLeft={1}>
              {fmtTokens(a().context ?? 0)}
            </text>
          </Show>
        </box>
        <box flexDirection="row" paddingLeft={GLYPH_W}>
          <text flexShrink={0} wrapMode="none">
            <span style={{ fg: theme.text.faint }}>{'·'.repeat(lane().before)}</span>
            <span style={{ fg: tone(a().status) }}>{'─'.repeat(lane().bar)}</span>
            <span style={{ fg: theme.text.faint }}>{'·'.repeat(lane().after)}</span>
          </text>
        </box>
      </box>
    ) as JSX.Element;
  };
  const [linkHover, setLinkHover] = createSignal(false);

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
          <b>Subagents</b>
        </text>
      </box>
      <Show when={props.open() && agents().length === 0}>
        <text fg={theme.text.muted}>no subagents yet</text>
      </Show>
      <Show when={props.open()}>
        <Index each={running()}>{(a, i) => entry(a, () => geometry()[i] ?? noLane)}</Index>
        <Show when={running().length > 0 && finished().length > 0}>
          <text> </text>
        </Show>
        <Index each={finished()}>
          {(a, i) => entry(a, () => geometry()[running().length + i] ?? noLane)}
        </Index>
        <Show when={hidden() > 0}>
          <box
            flexDirection="row"
            justifyContent="center"
            backgroundColor={hoverBg(linkHover())}
            onMouseOver={() => setLinkHover(true)}
            onMouseOut={() => setLinkHover(false)}
            onMouseUp={() => setAll((v) => !v)}
          >
            <text fg={blue()}>{all() ? 'show less' : `${hidden()} more…`}</text>
          </box>
        </Show>
      </Show>
    </box>
  );
}

/** The most saturated colour of a hue scale (`{ '100': RGBA, ... }`). */
const vivid = (scale: Record<string, RGBA>): RGBA | undefined => {
  const saturation = (color: RGBA) => {
    const [r = 0, g = 0, b = 0] = color.toInts();
    const max = Math.max(r, g, b);
    return max === 0 ? 0 : (max - Math.min(r, g, b)) / max;
  };
  return Object.values(scale).reduce<RGBA | undefined>(
    (best, color) => (!best || saturation(color) > saturation(best) ? color : best),
    undefined,
  );
};

/** Adds the Subagents section to the sidebar; returns its unregister. */
export function registerSubagentsSidebar(context: Plugin.Context): () => void {
  // Open/closed survives restarts, like the host's own sidebar sections.
  const [state, updateState] = context.storage.store('subagents', { initial: { open: true } });

  return context.ui.slot({
    append: 'sidebar.content',
    render: (props) => (
      <Subagents
        sessionID={props.sessionID}
        open={() => state.open}
        toggle={() => void updateState((draft) => void (draft.open = !draft.open))}
      />
    ),
  });
}
