// Folds each family of Antigravity tier models (`antigravity-gemini-4-neon-low`,
// `-medium`, `-high`, `-xhigh`) into one model, `antigravity-gemini-4-neon`, whose
// variants are the tiers. Google's Antigravity catalog lists every tier as its own
// model ID, so a variant can't pick the tier through settings: instead each
// request for the folded model is resolved to the tier model its variant names.
// The tier models stay registered, hidden from the picker, to serve those requests.
// Type-only import: the IDs below are branded strings, and importing the package
// at runtime would load it (and its own effect copy) into the shared server.
import type { Model, Plugin } from '@opencode/plugin';

const PROVIDER = 'google';
const TIERS = ['low', 'medium', 'high', 'xhigh'] as const;
const DEFAULT_TIER = 'medium';
const TIER_ID = /^(antigravity-.+)-(low|medium|high|xhigh)$/;

type Tier = (typeof TIERS)[number];

/** Folded model ID to the tiers it has, in TIERS order. */
export type Families = Map<string, Tier[]>;

/** Groups tier model IDs by family; a family needs two tiers to be folded. */
export function findFamilies(ids: Iterable<string>): Families {
  const found = new Map<string, Set<Tier>>();
  for (const id of ids) {
    const match = TIER_ID.exec(id);
    if (!match) {
      continue;
    }
    const [, base, tier] = match as unknown as [string, string, Tier];
    found.set(base, (found.get(base) ?? new Set()).add(tier));
  }
  const families: Families = new Map();
  for (const [base, tiers] of found) {
    if (tiers.size > 1) {
      families.set(
        base,
        TIERS.filter((tier) => tiers.has(tier)),
      );
    }
  }
  return families;
}

/** "Gemini 4 Neon (High) (Antigravity)" or "Gemini 4 Neon - High" to "Gemini 4 Neon". */
export function familyName(tierName: string): string {
  return tierName
    .replace(/ \(Antigravity\)$/, '')
    .replace(/ (\((low|medium|high|xhigh)\)|- (low|medium|high|xhigh))$/i, '');
}

/** The tier model that serves a request for `base` with `variant`. */
export function tierModel(base: string, tiers: Tier[], variant: string | undefined): string {
  const pick = (name: string | undefined) => tiers.find((tier) => tier === name);
  const tier = pick(variant) ?? pick(DEFAULT_TIER) ?? tiers[0];
  return `${base}-${tier}`;
}

export default {
  id: 'dotfiles.antigravity-efforts',
  async setup(ctx: Plugin.Context) {
    let families: Families = new Map();

    // Listed after opencode-antigravity-auth in `plugins`, so this runs after its
    // transforms: the tier models exist, and its model transform has already
    // disabled the folded IDs (not in its catalog) and any tier IDs the enabled
    // accounts can't serve. Config overrides (`disabled`, `name`, `limit`) apply
    // after every plugin, so this can't see them: config can hide or rename a
    // whole folded model, but can't drop a single tier from its variants.
    await ctx.model.transform((editor) => {
      const models = editor.list(PROVIDER);
      const enabled = new Set(
        models
          .filter((model) => model.enabled && model.status !== 'deprecated')
          .map((model) => String(model.id)),
      );
      const folded: Families = new Map();
      for (const [base, tiers] of findFamilies(enabled)) {
        // Never shadow a real, servable model that already has the folded ID.
        if (enabled.has(base)) {
          continue;
        }
        const pick = tiers.includes(DEFAULT_TIER) ? DEFAULT_TIER : tiers[0];
        const template = models.find((model) => String(model.id) === `${base}-${pick}`);
        if (!template) {
          continue;
        }
        folded.set(base, tiers);
        editor.update(PROVIDER, base, (model) => {
          Object.assign(model, structuredClone(template), {
            id: base as Model.ID,
            name: familyName(template.name),
            enabled: true,
            variants: tiers.map((tier) => ({ id: tier as Model.VariantID, settings: {} })),
          });
        });
        for (const tier of tiers) {
          editor.update(PROVIDER, `${base}-${tier}`, (model) => {
            // Keep tier models enabled so Model.available() (/api/model) still
            // reports their limit.context after experimental.model.resolve
            // switches the request to the tier ID; deprecated hides them from /models.
            model.status = 'deprecated';
          });
        }
      }
      families = folded;
    });

    await ctx.session.hook(
      'experimental.model.resolve',
      (event) => {
        const tiers = families.get(String(event.model.id));
        if (!tiers) {
          return;
        }
        // The tier model has no variants of its own, so the variant is dropped.
        event.model = {
          providerID: event.model.providerID,
          id: tierModel(String(event.model.id), tiers, event.model.variant) as Model.ID,
        };
      },
      { providerID: PROVIDER },
    );
  },
};
