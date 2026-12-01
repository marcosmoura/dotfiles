import { describe, expect, test } from 'bun:test';

import plugin, { familyName, findFamilies, tierModel } from '../index.js';

type Model = {
  id: string;
  providerID: string;
  name: string;
  enabled: boolean;
  status: 'alpha' | 'beta' | 'deprecated' | 'active';
  variants: unknown[];
};
type Ref = { providerID: string; id: string; variant?: string };

/** Runs the plugin's transform over `models` and returns the result and its resolve hook. */
async function run(models: Model[]) {
  const state = new Map(models.map((model) => [model.id, structuredClone(model)]));
  let transform: ((editor: unknown) => void) | undefined;
  let resolve: ((event: { model: Ref }) => void) | undefined;
  const ctx = {
    model: { transform: async (callback: typeof transform) => void (transform = callback) },
    session: {
      hook: async (name: string, callback: typeof resolve) => {
        if (name === 'experimental.model.resolve') {
          resolve = callback;
        }
      },
    },
  };
  await plugin.setup(ctx as never);
  transform!({
    list: (providerID: string) => [...state.values()].filter((m) => m.providerID === providerID),
    update: (providerID: string, id: string, update: (model: Model) => void) => {
      // The real editor starts a new ID from a full default Model.Info; the plugin
      // overwrites every field it needs, so a bare stub is enough here.
      const model = state.get(id) ?? ({ id, providerID } as Model);
      update(model);
      state.set(id, model);
    },
  });
  const route = (id: string, variant?: string) => {
    const event: { model: Ref } = { model: { providerID: 'google', id, variant } };
    resolve!(event);
    return event.model;
  };
  return { state, route };
}

const model = (
  id: string,
  name = id,
  enabled = true,
  status: Model['status'] = 'active',
): Model => ({
  id,
  providerID: 'google',
  name,
  enabled,
  status,
  variants: [],
});

describe('findFamilies', () => {
  test('folds tier IDs by family, tiers in effort order', () => {
    const families = findFamilies([
      'antigravity-gemini-4-neon-xhigh',
      'antigravity-gemini-4-neon-low',
      'antigravity-gemini-4-neon-high',
      'antigravity-gemini-4-hydrogen-tiered-high',
      'antigravity-gemini-4-hydrogen-tiered-xhigh',
      'antigravity-gemini-4-hydrogen-medium',
      'antigravity-gemini-4-hydrogen-low',
    ]);
    expect([...families]).toEqual([
      ['antigravity-gemini-4-neon', ['low', 'high', 'xhigh']],
      ['antigravity-gemini-4-hydrogen-tiered', ['high', 'xhigh']],
      ['antigravity-gemini-4-hydrogen', ['low', 'medium']],
    ]);
  });

  test('skips single tiers, untiered and non-Antigravity models', () => {
    const families = findFamilies([
      'antigravity-gpt-oss-120b-medium',
      'antigravity-gemini-3.5-flash-lite',
      'gemini-4-neon-low',
      'gemini-4-neon-high',
    ]);
    expect(families.size).toBe(0);
  });
});

describe('familyName', () => {
  test('strips the tier and the Antigravity suffix', () => {
    expect(familyName('Gemini 4 Neon (High) (Antigravity)')).toBe('Gemini 4 Neon');
    expect(familyName('Gemini 4 Neon (XHigh) (Antigravity)')).toBe('Gemini 4 Neon');
    expect(familyName('Gemini 4 Neon - Medium')).toBe('Gemini 4 Neon');
    expect(familyName('Gemini 4 Neon')).toBe('Gemini 4 Neon');
  });
});

describe('plugin', () => {
  const neon = 'antigravity-gemini-4-neon';

  test('folds a family into one model and hides its tiers', async () => {
    const { state } = await run([
      model(`${neon}-low`, 'Gemini 4 Neon (Low) (Antigravity)'),
      model(`${neon}-medium`, 'Gemini 4 Neon (Medium) (Antigravity)'),
      model(`${neon}-high`, 'Gemini 4 Neon (High) (Antigravity)'),
    ]);
    const folded = state.get(neon)!;
    expect(folded.name).toBe('Gemini 4 Neon');
    expect(folded.enabled).toBe(true);
    expect(folded.variants.map((v) => (v as { id: string }).id)).toEqual(['low', 'medium', 'high']);
    for (const tier of ['low', 'medium', 'high']) {
      expect(state.get(`${neon}-${tier}`)!.enabled).toBe(true);
      expect(state.get(`${neon}-${tier}`)!.status).toBe('deprecated');
    }
  });

  test("routes requests for the folded model to the variant's tier", async () => {
    const { route } = await run([
      model(`${neon}-low`),
      model(`${neon}-medium`),
      model(`${neon}-xhigh`),
    ]);
    expect(route(neon, 'xhigh')).toEqual({ providerID: 'google', id: `${neon}-xhigh` });
    expect(route(neon)).toEqual({ providerID: 'google', id: `${neon}-medium` });
    expect(route('gemini-4-carbon', 'high')).toEqual({
      providerID: 'google',
      id: 'gemini-4-carbon',
      variant: 'high',
    });
  });

  test('ignores tiers that are already disabled', async () => {
    const { state, route } = await run([
      model(`${neon}-low`),
      model(`${neon}-high`, undefined, false),
    ]);
    expect(state.has(neon)).toBe(false);
    expect(state.get(`${neon}-low`)!.enabled).toBe(true);
    expect(state.get(`${neon}-low`)!.status).toBe('active');
    expect(route(neon, 'high').id).toBe(neon);
  });

  test('ignores tiers that are already deprecated', async () => {
    const { state, route } = await run([
      model(`${neon}-low`),
      model(`${neon}-high`, undefined, true, 'deprecated'),
    ]);
    expect(state.has(neon)).toBe(false);
    expect(state.get(`${neon}-low`)!.status).toBe('active');
    expect(route(neon, 'high').id).toBe(neon);
  });

  test('never replaces a real model that has the folded ID', async () => {
    const { state, route } = await run([
      model(neon, 'Real'),
      model(`${neon}-low`),
      model(`${neon}-high`),
    ]);
    expect(state.get(neon)!.name).toBe('Real');
    expect(state.get(`${neon}-low`)!.enabled).toBe(true);
    expect(state.get(`${neon}-low`)!.status).toBe('active');
    expect(route(neon, 'high').id).toBe(neon);
  });

  test('folds over a disabled model at the folded ID', async () => {
    // A config entry for the folded ID that the Antigravity plugin then disabled.
    const { state, route } = await run([
      model(neon, 'Config', false),
      model(`${neon}-low`, 'Gemini 4 Neon (Low) (Antigravity)'),
      model(`${neon}-high`, 'Gemini 4 Neon (High) (Antigravity)'),
    ]);
    expect(state.get(neon)!.name).toBe('Gemini 4 Neon');
    expect(state.get(neon)!.enabled).toBe(true);
    expect(route(neon, 'high').id).toBe(`${neon}-high`);
  });
});

describe('tierModel', () => {
  const base = 'antigravity-gemini-4-neon';

  test("uses the variant's tier", () => {
    expect(tierModel(base, ['low', 'medium', 'high'], 'high')).toBe(`${base}-high`);
  });

  test('defaults to medium, else the lowest tier', () => {
    expect(tierModel(base, ['low', 'medium', 'high'], undefined)).toBe(`${base}-medium`);
    expect(tierModel(base, ['high', 'xhigh'], undefined)).toBe(`${base}-high`);
    expect(tierModel(base, ['high', 'xhigh'], 'bogus')).toBe(`${base}-high`);
  });
});
