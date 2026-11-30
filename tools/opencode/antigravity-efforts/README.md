# OpenCode Antigravity Efforts

Local OpenCode V2 server plugin that shows each family of Antigravity tier
models as one model with an effort picker.

[opencode-antigravity-auth](https://www.npmjs.com/package/opencode-antigravity-auth)
lists every reasoning tier Google's Antigravity catalog advertises as its own
model: `google/antigravity-gemini-4-neon-low`, `-medium`, `-high`, `-xhigh`.
This plugin replaces them in `/models` with `google/antigravity-gemini-4-neon`
("Gemini 4 Neon"), whose variants are the tiers, so the effort can be cycled
like any other model's.

## How it works

- A model transform groups the enabled `antigravity-<family>-<tier>` models
  (tiers `low`, `medium`, `high`, `xhigh`; at least two per family) into one
  model per family, copied from its medium tier (else the lowest), and hides
  the tier models.
- An `experimental.model.resolve` hook sends each request for a folded model
  to the tier its variant names, `medium` when no variant is set.
- A family is skipped when a real, enabled model already has its folded ID.

## Configuration

List it right after `opencode-antigravity-auth` in `opencode.jsonc`; it builds
on that plugin's models:

```jsonc
{
  "plugins": [
    "opencode-antigravity-auth@2.1.2",
    "~/Projects/dotfiles/tools/opencode/antigravity-efforts",
  ],
}
```

Reference a folded model with its variant, e.g.
`google/antigravity-gemini-4-neon#high`.

Config overrides apply after every plugin, so the plugin can't see them. To
hide or rename a family, set `disabled` or `name` on its folded ID under
`providers.google.models`; disabling a single tier ID does not remove that
effort from the folded model.

## Limits

- Folded IDs only work in Session requests (agent loop, titles, compaction).
  Code that calls a model outside a Session, such as another plugin's own model
  calls, must use the full tier ID.
- New families Google adds are folded automatically.

## Development

```bash
pnpm install
pnpm test
pnpm typecheck
```

OpenCode's shared background service caches a local plugin's server code, so
an edit takes effect only after `opencode service restart`, which interrupts
every open session.
