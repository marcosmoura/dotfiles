// What the Skills section shows: the skills the session's location has, each with its state in the
// session. OpenCode marks no load in its data; a session's messages show them: a call of the
// `skill` tool, a `skill` message (the user ran one), or a skill attached to a user prompt.

/** A skill as the location lists it. */
export interface SkillEntry {
  id: string;
  name: string;
  description?: string;
  autoinvoke?: boolean;
  path?: string;
  /** SKILL.md without its frontmatter. */
  content?: string;
}

export interface PermissionRule {
  action: string;
  resource: string;
  effect: string;
}

/** A skill's state in the session, from its latest load. */
export type LoadState = 'loading' | 'loaded' | 'error';

/**
 * `available`: listed for the model to load. `manual`: left out of the model's list (no
 * description, `autoinvoke: false`, or a permission denies it), loaded only when asked for.
 */
export type SkillState = LoadState | 'available' | 'manual';

export interface Skill {
  id: string;
  name: string;
  state: SkillState;
  /** About how many tokens loading it adds to the context; unknown for one no longer listed. */
  tokens?: number;
}

/** The fields of a session message this reads. */
export interface SkillMessage {
  id: string;
  type: string;
  status?: string;
  skill?: string;
  skills?: Array<{ id?: string }>;
  content?: Array<{
    type?: string;
    name?: string;
    state?: {
      status?: string;
      /** The tool's input: while the model still writes it, the JSON so far as a string. */
      input?: { id?: unknown } | string;
      content?: Array<{ text?: unknown }>;
    };
  }>;
}

/** Whether a message has anything to do with skills: the ones worth keeping from older pages. */
export const touchesSkills = (message: SkillMessage) =>
  (message.type === 'compaction' && message.status === 'completed') || loadsOf(message).length > 0;

/** The skill loads a message shows, in order. */
export function loadsOf(message: SkillMessage): Array<{ id: string; state: LoadState }> {
  if (message.type === 'skill' && message.skill) {
    return [{ id: message.skill, state: 'loaded' }];
  }
  if (message.type === 'user') {
    return (message.skills ?? []).flatMap((s): Array<{ id: string; state: LoadState }> =>
      s.id ? [{ id: s.id, state: 'loaded' }] : [],
    );
  }
  if (message.type !== 'assistant') {
    return [];
  }
  return (message.content ?? []).flatMap((part): Array<{ id: string; state: LoadState }> => {
    const input = part.state?.input;
    const id = typeof input === 'string' ? /"id"\s*:\s*"([^"]+)"/.exec(input)?.[1] : input?.id;
    if (part.type !== 'tool' || part.name !== 'skill' || typeof id !== 'string' || !id) {
      return [];
    }
    const status = part.state?.status;
    if (status === 'error') {
      return [{ id, state: 'error' }];
    }
    if (status !== 'completed') {
      return [{ id, state: 'loading' }];
    }
    // A completed call that did not hand the skill over (refused, not found) loaded nothing.
    const handed = (part.state?.content ?? []).some(
      (c) => typeof c.text === 'string' && c.text.startsWith('<skill_content'),
    );
    return [{ id, state: handed ? 'loaded' : 'error' }];
  });
}

/**
 * Each skill's state from the session's messages, oldest first. A finished compaction starts
 * over: it may have summarised a skill's instructions away. A load after a successful one cannot
 * undo it: the skill is in the context already.
 */
export function loadStates(messages: readonly SkillMessage[]): Map<string, LoadState> {
  const states = new Map<string, LoadState>();
  for (const message of messages) {
    if (message.type === 'compaction' && message.status === 'completed') {
      states.clear();
    }
    for (const { id, state } of loadsOf(message)) {
      if (states.get(id) !== 'loaded') {
        states.set(id, state);
      }
    }
  }
  return states;
}

/** OpenCode's permission wildcards: `*` any run, `?` one character, a trailing ` *` optional. */
const matches = (input: string, pattern: string) => {
  let source = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  if (source.endsWith(' .*')) {
    source = `${source.slice(0, -3)}( .*)?`;
  }
  return new RegExp(`^${source}$`, 's').test(input);
};

/** Whether the model is offered the skill: described, auto-invocable, not denied (last rule wins). */
export function offered(skill: SkillEntry, rules: readonly PermissionRule[]): boolean {
  if (skill.description === undefined || skill.autoinvoke === false) {
    return false;
  }
  const rule = [...rules]
    .reverse()
    .find((r) => matches('skill', r.action) && matches(skill.id, r.resource));
  return rule?.effect !== 'deny';
}

/** About 4 bytes of UTF-8 a token: an estimate for display, not the model's own count. */
export const estimateTokens = (text: string) =>
  Math.ceil(new TextEncoder().encode(text).length / 4);

/**
 * About what loading a skill adds to the context: the skill tool's answer, as OpenCode
 * (packages/core/src/skill.ts, `toModelOutput`) wraps the skill's text, without the list of the
 * skill's files it samples.
 */
export function loadTokens(skill: {
  id?: string;
  name: string;
  path?: string;
  content?: string;
}): number {
  // A skill with no file of its own (an MCP one) has `skill://<id>` for its directory.
  const base = skill.path?.startsWith('skill://')
    ? `skill://${skill.id ?? skill.name}`
    : (skill.path ?? '').replace(/[\\/][^\\/]*$/, '');
  return estimateTokens(
    [
      `<skill_content name="${skill.name}">`,
      `# Skill: ${skill.name}`,
      '',
      (skill.content ?? '').trim(),
      '',
      `Base directory for this skill: ${base}`,
      'Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.',
      'Note: file list is sampled.',
      '',
      '<skill_files>',
      '</skill_files>',
      '</skill_content>',
    ].join('\n'),
  );
}

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

/** `~1.2k`: a token estimate as the Skills section writes it. */
export const formatTokens = (tokens: number) => `~${compact.format(tokens).toLowerCase()}`;

const RANK: Record<SkillState, number> = {
  loading: 0,
  loaded: 0,
  error: 0,
  available: 1,
  manual: 2,
};

/**
 * The skills to list: loaded ones (and ones loading or failing) first, then the ones offered to
 * the model, then the rest, each by name. A skill loaded in the session that the location no
 * longer lists stays, under its ID.
 */
export function skillsOf(
  entries: readonly SkillEntry[],
  rules: readonly PermissionRule[],
  states: ReadonlyMap<string, LoadState>,
): Skill[] {
  const byID = new Map<string, Skill>();
  for (const entry of entries) {
    if (!entry.id || byID.has(entry.id)) {
      continue;
    }
    const state = states.get(entry.id) ?? (offered(entry, rules) ? 'available' : 'manual');
    const name = entry.name || entry.id;
    // An empty text is a skill whose body loads only when it is (an MCP one): nothing to count.
    const tokens = entry.content ? loadTokens({ ...entry, name }) : undefined;
    byID.set(entry.id, { id: entry.id, name, state, ...(tokens === undefined ? {} : { tokens }) });
  }
  for (const [id, state] of states) {
    if (!byID.has(id)) {
      byID.set(id, { id, name: id, state });
    }
  }
  return [...byID.values()].sort(
    (a, b) =>
      RANK[a.state] - RANK[b.state] ||
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
      a.id.localeCompare(b.id),
  );
}

/** The header's count while closed, as MCP's `(3 active)`. */
export function summaryOf(skills: readonly Skill[]): string {
  const count = (state: SkillState) => skills.filter((s) => s.state === state).length;
  const errors = count('error');
  const parts = [`${count('loaded')} loaded`, `${count('available')} available`];
  if (errors > 0) {
    parts.push(`${errors} error${errors > 1 ? 's' : ''}`);
  }
  return `(${parts.join(', ')})`;
}
