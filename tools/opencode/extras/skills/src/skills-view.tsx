// A sidebar section with the skills of the session's location and their state in the session,
// drawn like OpenCode's own MCP section: a dot and a name per skill, its state on the right, and a
// count in the header while closed.
import type { Plugin } from '@opencode/plugin/tui';
import { usePlugin } from '@opencode/plugin/tui';
import { createEffect, createMemo, createResource, For, onCleanup, Show } from 'solid-js';

import {
  formatTokens,
  loadStates,
  skillsOf,
  summaryOf,
  touchesSkills,
  type PermissionRule,
  type SkillEntry,
  type SkillMessage,
  type SkillState,
} from './skills.js';

/** Pages of older messages read for the skills loaded before them, at most. */
const MAX_PAGES = 20;
const PAGE = 200;
/** A failed read of the older messages is tried again after this long. */
const RETRY = 30_000;

/**
 * Words only for the states that need one: the rest show in the dot and the name (green and bold
 * when loaded, grey for available, grey and dim when left to the user).
 */
const LABEL: Partial<Record<SkillState, string>> = {
  loading: 'Loading',
  error: 'Error',
};

interface SessionFields {
  agent?: string;
  permissions?: PermissionRule[];
  location?: { directory?: string };
}

/** A session's older messages that touch skills, and whether reading them stopped on an error. */
interface Older {
  sessionID: string;
  messages: SkillMessage[];
  failed: boolean;
}

/**
 * The session's messages that touch skills, newest page first, back to its last finished
 * compaction: the host holds only the pages the transcript has loaded. Reading stops once
 * `current` says the section shows another session; an error keeps what was read so far.
 */
export async function olderMessages(
  context: Plugin.Context,
  sessionID: string,
  current: () => boolean = () => true,
): Promise<Older> {
  const kept: SkillMessage[] = [];
  let cursor: string | undefined;
  try {
    for (let page = 0; page < MAX_PAGES && current(); page += 1) {
      const response = await context.client.message.list(
        cursor ? { sessionID, limit: PAGE, cursor } : { sessionID, limit: PAGE, order: 'desc' },
      );
      for (const message of response.data as SkillMessage[]) {
        if (touchesSkills(message)) {
          kept.push(message);
        }
        if (message.type === 'compaction' && message.status === 'completed') {
          return { sessionID, messages: kept, failed: false };
        }
      }
      cursor = response.cursor.next ?? undefined;
      if (!cursor) {
        break;
      }
    }
  } catch {
    return { sessionID, messages: kept, failed: true };
  }
  return { sessionID, messages: kept, failed: false };
}

function Skills(props: { sessionID: string; open: () => boolean; toggle: () => void }) {
  const context = usePlugin();
  const theme = context.theme;
  const session = createMemo(
    () => context.data.session.get(props.sessionID) as SessionFields | undefined,
  );
  const location = () =>
    session()?.location as Parameters<typeof context.data.location.skill.list>[0];

  // Skills and agents not read yet for the location: ask the host once per location.
  const asked = new Set<string>();
  createEffect(() => {
    const at = location();
    const key = at?.directory ?? '';
    if (asked.has(key)) {
      return;
    }
    const skills = context.data.location.skill.list(at);
    const agents = context.data.location.agent.list(at);
    if (skills === undefined || agents === undefined) {
      asked.add(key);
      if (skills === undefined) {
        void context.data.location.skill.sync(at).catch(() => {});
      }
      if (agents === undefined) {
        void context.data.location.agent.sync(at).catch(() => {});
      }
    }
  });
  const entries = createMemo(
    () => (context.data.location.skill.list(location()) ?? []) as SkillEntry[],
  );
  // The agent's rules, then the session's own, as the host weighs them: the last match wins. A
  // session without an agent runs the default one, which the host lists first.
  const rules = createMemo((): PermissionRule[] => {
    const agents = context.data.location.agent.list(location());
    const id = session()?.agent;
    const agent = id === undefined ? agents?.[0] : agents?.find((a) => a.id === id);
    return [...(agent?.permissions ?? []), ...(session()?.permissions ?? [])];
  });
  // Read once per session; what comes after is in the host's own list. A failed read is tried
  // again a while later.
  const [older, { refetch }] = createResource(
    () => props.sessionID,
    (id) => olderMessages(context, id, () => props.sessionID === id),
  );
  createEffect(() => {
    if (older.latest?.failed && older.latest.sessionID === props.sessionID) {
      const timer = setTimeout(() => void refetch(), RETRY);
      onCleanup(() => clearTimeout(timer));
    }
  });
  const skills = createMemo(() => {
    const byID = new Map<string, SkillMessage>();
    // Another session's, while this one's are read: none.
    const read = older.latest;
    for (const message of read?.sessionID === props.sessionID ? read.messages : []) {
      byID.set(message.id, message);
    }
    for (const message of context.data.session.message.list(props.sessionID) as SkillMessage[]) {
      byID.set(message.id, message);
    }
    const messages = [...byID.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return skillsOf(entries(), rules(), loadStates(messages));
  });

  const dot = (state: SkillState) => {
    if (state === 'loaded') {
      return theme.text.feedback.success.base;
    }
    if (state === 'loading') {
      return theme.text.feedback.warning.base;
    }
    if (state === 'error') {
      return theme.text.feedback.error.base;
    }
    return theme.text.muted;
  };
  // Columns as wide as their widest entry, so the estimates line up whatever the state.
  const tokensWidth = createMemo(() =>
    Math.max(
      0,
      ...skills().map((s) => (s.tokens === undefined ? 0 : formatTokens(s.tokens).length)),
    ),
  );
  const stateWidth = createMemo(() =>
    Math.max(0, ...skills().map((s) => LABEL[s.state]?.length ?? 0)),
  );
  // As MCP: a short list is always open, with no toggle.
  const foldable = () => skills().length > 2;
  const shown = () => !foldable() || props.open();

  return (
    <Show when={skills().length > 0}>
      <box>
        <box flexDirection="row" gap={1} onMouseDown={() => foldable() && props.toggle()}>
          <Show when={foldable()}>
            <text fg={theme.text.base}>{props.open() ? '▼' : '▶'}</text>
          </Show>
          <text fg={theme.text.base}>
            <b>Skills</b>
            <Show when={!shown()}>
              <span style={{ fg: theme.text.muted }}>{` ${summaryOf(skills())}`}</span>
            </Show>
          </text>
        </box>
        <Show when={shown()}>
          <For each={skills()}>
            {(skill) => (
              <box flexDirection="row" gap={1} minWidth={0}>
                <text flexShrink={0} fg={dot(skill.state)}>
                  •
                </text>
                <text
                  fg={skill.state === 'manual' ? theme.text.muted : theme.text.base}
                  wrapMode="none"
                  truncate
                  flexGrow={1}
                  flexShrink={1}
                  minWidth={0}
                >
                  {skill.state === 'loaded' ? <b>{skill.name}</b> : skill.name}
                </text>
                <Show when={tokensWidth() > 0}>
                  <text
                    fg={theme.text.muted}
                    wrapMode="none"
                    flexShrink={0}
                    width={tokensWidth()}
                    textAlign="right"
                  >
                    {skill.tokens === undefined ? '' : formatTokens(skill.tokens)}
                  </text>
                </Show>
                <Show when={stateWidth() > 0}>
                  <text
                    fg={
                      skill.state === 'error'
                        ? theme.text.feedback.error.base
                        : theme.text.feedback.warning.base
                    }
                    wrapMode="none"
                    flexShrink={0}
                    width={stateWidth()}
                    textAlign="right"
                  >
                    {LABEL[skill.state] ?? ''}
                  </text>
                </Show>
              </box>
            )}
          </For>
        </Show>
      </box>
    </Show>
  );
}

/** Adds the Skills section to the sidebar. Returns its unregister. */
export function registerSkillsSidebar(context: Plugin.Context): () => void {
  // Open/closed survives restarts, like the host's own sidebar sections.
  const [state, updateState] = context.storage.store('skills', { initial: { open: true } });
  return context.ui.slot({
    append: 'sidebar.content',
    render: (props) => (
      <Skills
        sessionID={props.sessionID}
        open={() => state.open}
        toggle={() => void updateState((draft) => void (draft.open = !draft.open))}
      />
    ),
  });
}
