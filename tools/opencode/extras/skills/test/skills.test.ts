import { describe, expect, test } from 'bun:test';

import {
  estimateTokens,
  formatTokens,
  loadsOf,
  loadStates,
  loadTokens,
  offered,
  skillsOf,
  summaryOf,
  touchesSkills,
} from '../src/skills.js';

const call = (id: string, status: string, text = `<skill_content name="${id}">`) => ({
  type: 'tool',
  name: 'skill',
  state: { status, input: { id }, content: status === 'completed' ? [{ text }] : [] },
});
const answer = (id: string, ...content: unknown[]) => ({
  id,
  type: 'assistant',
  content: content as never,
});

describe('loadsOf', () => {
  test('a skill tool call, by how it went', () => {
    const message = answer(
      'm1',
      { type: 'text', text: 'hi' },
      call('deck', 'completed'),
      call('rex', 'running'),
      call('gone', 'error'),
      // Completed without handing the skill over: it loaded nothing.
      call('denied', 'completed', 'Skill not found'),
      { type: 'tool', name: 'read', state: { status: 'completed', input: { id: 'x' } } },
    );
    expect(loadsOf(message)).toEqual([
      { id: 'deck', state: 'loaded' },
      { id: 'rex', state: 'loading' },
      { id: 'gone', state: 'error' },
      { id: 'denied', state: 'error' },
    ]);
  });

  test('a call whose input the model is still writing, from the JSON so far', () => {
    const streaming = {
      type: 'tool',
      name: 'skill',
      state: { status: 'streaming', input: '{"id": "deck", "na' },
    };
    const early = { type: 'tool', name: 'skill', state: { status: 'streaming', input: '{"i' } };
    expect(loadsOf(answer('m1', streaming, early))).toEqual([{ id: 'deck', state: 'loading' }]);
  });

  test('a skill the user ran, or attached to a prompt', () => {
    expect(loadsOf({ id: 'm1', type: 'skill', skill: 'deck' })).toEqual([
      { id: 'deck', state: 'loaded' },
    ]);
    expect(loadsOf({ id: 'm2', type: 'user', skills: [{ id: 'rex' }, {}] })).toEqual([
      { id: 'rex', state: 'loaded' },
    ]);
    expect(loadsOf({ id: 'm3', type: 'user' })).toEqual([]);
  });

  test('touchesSkills keeps loads and finished compactions only', () => {
    expect(touchesSkills(answer('m1', call('deck', 'completed')))).toBe(true);
    expect(touchesSkills({ id: 'm2', type: 'compaction', status: 'completed' })).toBe(true);
    expect(touchesSkills({ id: 'm3', type: 'compaction', status: 'running' })).toBe(false);
    expect(touchesSkills(answer('m4', { type: 'text' }))).toBe(false);
  });
});

describe('loadStates', () => {
  test('the latest load counts, but nothing undoes a successful one', () => {
    const states = loadStates([
      answer('m1', call('deck', 'error')),
      answer('m2', call('deck', 'completed'), call('rex', 'completed')),
      answer('m3', call('rex', 'error')),
    ]);
    expect([...states]).toEqual([
      ['deck', 'loaded'],
      ['rex', 'loaded'],
    ]);
  });

  test('a finished compaction starts over', () => {
    const states = loadStates([
      answer('m1', call('deck', 'completed')),
      { id: 'm2', type: 'compaction', status: 'completed' },
      answer('m3', call('rex', 'running')),
    ]);
    expect([...states]).toEqual([['rex', 'loading']]);
  });
});

describe('offered', () => {
  const skill = { id: 'deck', name: 'deck', description: 'Drive deck' };

  test('needs a description and auto-invoking', () => {
    expect(offered(skill, [])).toBe(true);
    expect(offered({ ...skill, description: undefined }, [])).toBe(false);
    expect(offered({ ...skill, autoinvoke: false }, [])).toBe(false);
  });

  test('the last matching permission rule decides', () => {
    const deny = { action: 'skill', resource: 'de*', effect: 'deny' };
    const allow = { action: '*', resource: 'deck', effect: 'allow' };
    expect(offered(skill, [deny])).toBe(false);
    expect(offered(skill, [deny, allow])).toBe(true);
    expect(offered(skill, [allow, deny])).toBe(false);
    expect(offered(skill, [{ action: 'read', resource: '*', effect: 'deny' }])).toBe(true);
  });
});

describe('skillsOf', () => {
  test('loaded first, then offered, then the rest, each by name', () => {
    const entries = [
      { id: 'zed', name: 'zed', description: 'z' },
      { id: 'rex', name: 'rex', description: 'r' },
      { id: 'browser', name: 'Browser' },
      { id: 'apple', name: 'apple', description: 'a' },
      { id: 'deck', name: 'deck', description: 'd' },
      { id: 'deck', name: 'deck again', description: 'd' },
    ];
    const states = new Map([
      ['rex', 'loaded' as const],
      ['deck', 'error' as const],
      // Loaded, but no longer listed: kept under its ID.
      ['old', 'loaded' as const],
    ]);
    expect(skillsOf(entries, [], states)).toEqual([
      { id: 'deck', name: 'deck', state: 'error' },
      { id: 'old', name: 'old', state: 'loaded' },
      { id: 'rex', name: 'rex', state: 'loaded' },
      { id: 'apple', name: 'apple', state: 'available' },
      { id: 'zed', name: 'zed', state: 'available' },
      { id: 'browser', name: 'Browser', state: 'manual' },
    ]);
  });

  test('summaryOf counts as MCP does while closed', () => {
    const skills = skillsOf(
      [
        { id: 'a', name: 'a', description: 'a' },
        { id: 'b', name: 'b', description: 'b' },
        { id: 'c', name: 'c' },
      ],
      [],
      new Map([['a', 'loaded' as const]]),
    );
    expect(summaryOf(skills)).toBe('(1 loaded, 1 available)');
    expect(
      summaryOf([
        { id: 'x', name: 'x', state: 'error' },
        { id: 'y', name: 'y', state: 'error' },
      ]),
    ).toBe('(0 loaded, 0 available, 2 errors)');
  });
});

describe('token estimates', () => {
  test('about 4 bytes of UTF-8 a token', () => {
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    // 'é' is 2 bytes.
    expect(estimateTokens('éé')).toBe(1);
  });

  test('loading a skill costs its text wrapped as the skill tool hands it over', () => {
    const bare = loadTokens({ name: 'deck', path: '/s/deck/SKILL.md', content: '' });
    expect(bare).toBeGreaterThan(40);
    expect(loadTokens({ name: 'deck', path: '/s/deck/SKILL.md', content: 'x'.repeat(4000) })).toBe(
      bare + 1000,
    );
  });

  test('skillsOf adds the estimate when the location gave the skill text', () => {
    const [gone, listed] = skillsOf(
      [{ id: 'deck', name: 'deck', description: 'd', content: 'x'.repeat(400) }],
      [],
      new Map([['old', 'loaded' as const]]),
    );
    expect(gone).toEqual({ id: 'old', name: 'old', state: 'loaded' });
    expect(listed!.tokens).toBe(loadTokens({ name: 'deck', content: 'x'.repeat(400) }));
  });

  test('a skill whose body loads only when it is (empty text) has no estimate', () => {
    const [skill] = skillsOf(
      [{ id: 'docs', name: 'Docs', description: 'd', content: '' }],
      [],
      new Map(),
    );
    expect(skill!.tokens).toBeUndefined();
  });

  test('formatTokens is short', () => {
    expect(formatTokens(950)).toBe('~950');
    expect(formatTokens(1234)).toBe('~1.2k');
    expect(formatTokens(15_000)).toBe('~15k');
  });
});
