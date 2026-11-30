// A sidebar section listing the subagents of the session on one timeline, three lines each: its
// status, title and clock; its run on the shared time axis; its agent, model and variant, with how
// full its context is at the line's end. A click on a lane opens that subagent's session.
import { Plugin, usePlugin } from '@opencode/plugin/tui';
import { createEffect, createMemo, createSignal, Index, onCleanup, Show, untrack } from 'solid-js';

import {
  axisEnd,
  contextOf,
  endOf,
  fmtClock,
  fmtTokens,
  lanes,
  prettyModel,
  shorten,
  statusOf,
  tally,
  treeOrder,
  type Status,
} from './timeline.js';

/** Room for a clock up to `9:59:59`. */
const CLOCK = 7;
/** The glyph column: the glyph and a space. */
const GLYPH_W = 2;
const GLYPH: Record<Status, string> = { running: '◐', done: '✓', failed: '✕', stopped: '■' };

type Context = ReturnType<typeof usePlugin>;
type SessionInfo = NonNullable<ReturnType<Context['data']['session']['get']>>;
/** The store accepts `children`, which the plugin's `Data` type leaves out. */
type SyncWithChildren = (sessionID: string, options?: { children?: boolean }) => Promise<void>;

interface Agent {
  id: string;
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
  const tone = (status: Status) =>
    status === 'running'
      ? theme.text.feedback.warning.base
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

  const agents = createMemo((): Agent[] => {
    let top = 0;
    return children().map(({ session: s, depth }) => {
      const status = statusOf(s, context.data.session.status(s.id) === 'running');
      const title = s.title ?? s.agent ?? 'subagent';
      return {
        id: s.id,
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

  // The clocks and the timeline's right edge move only while something runs; at rest the axis
  // ends where the last subagent did, so a finished timeline holds still.
  const [now, setNow] = createSignal(Date.now());
  const anyRunning = createMemo(() => agents().some((a) => a.status === 'running'));
  createEffect(() => {
    if (!anyRunning()) {
      return;
    }
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => clearInterval(timer));
  });

  // The title takes the row up to the clock; the lane below it takes the whole row.
  const [width, setWidth] = createSignal(0);
  const labelW = () => Math.max(0, width() - GLYPH_W - CLOCK - 1);
  const laneW = () => Math.max(0, width() - GLYPH_W);
  const geometry = createMemo(() => {
    const list = agents();
    return lanes(list, anyRunning() ? now() : axisEnd(list), laneW());
  });
  const counts = createMemo(() => tally(agents()));
  const dot = () => <span style={{ fg: theme.text.faint }}>{' · '}</span>;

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
      {/* The stopped count goes without its word: with it, the line outgrows the sidebar. */}
      <text wrapMode="none">
        <span style={{ fg: tone('running') }}>{`● ${counts().run} run`}</span>
        {dot()}
        <span style={{ fg: tone('done') }}>{`✓ ${counts().done} done`}</span>
        {dot()}
        <span style={{ fg: tone('failed') }}>{`✕ ${counts().err} errors`}</span>
        <Show when={counts().stopped > 0}>
          {dot()}
          <span style={{ fg: tone('stopped') }}>{`■ ${counts().stopped}`}</span>
        </Show>
      </text>
      <Show when={props.open() && agents().length === 0}>
        <text fg={theme.text.muted}>no subagents yet</text>
      </Show>
      <Show when={props.open()}>
        <Index each={agents()}>
          {(a, i) => {
            const lane = () => geometry()[i] ?? { before: 0, bar: 0, after: 0 };
            const clock = () => fmtClock((a().end ?? now()) - a().start);
            return (
              <box
                flexDirection="column"
                onMouseUp={() => context.ui.router.navigate({ type: 'session', sessionID: a().id })}
              >
                <box flexDirection="row">
                  <text fg={tone(a().status)} width={GLYPH_W} flexShrink={0}>
                    {GLYPH[a().status]}
                  </text>
                  <text
                    fg={theme.text.base}
                    flexGrow={1}
                    flexShrink={1}
                    minWidth={0}
                    wrapMode="none"
                  >
                    {shorten(a().label, labelW())}
                  </text>
                  <box
                    width={CLOCK + 1}
                    flexShrink={0}
                    flexDirection="row"
                    justifyContent="flex-end"
                  >
                    <text fg={theme.text.muted}>{clock()}</text>
                  </box>
                </box>
                <box flexDirection="row" paddingLeft={GLYPH_W}>
                  <text flexShrink={0} wrapMode="none">
                    <span style={{ fg: theme.text.faint }}>{'·'.repeat(lane().before)}</span>
                    <span style={{ fg: tone(a().status) }}>{'━'.repeat(lane().bar)}</span>
                    <span style={{ fg: theme.text.faint }}>{'·'.repeat(lane().after)}</span>
                  </text>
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
              </box>
            );
          }}
        </Index>
      </Show>
    </box>
  );
}

export default Plugin.define({
  id: 'dotfiles.subagents.tui',
  setup(context) {
    const [state, updateState] = context.storage.store('state', { initial: { open: true } });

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
  },
});
