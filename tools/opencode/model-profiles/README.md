# OpenCode Model Profiles

Local OpenCode V2 TUI plugin that switches every model slot (`model` plus the
six `agents.*.model` fields) at once with `/profile`.

## Configuration

Profiles live in `~/.config/opencode/model-profiles.jsonc`, or in a project's
`.opencode/model-profiles.jsonc`. The nearest project file walking up from the
project wins; otherwise the global file is used. In each directory
`model-profiles.jsonc` is tried before `model-profiles.json` (same format,
kept for migration). Comments and trailing commas are allowed.

```jsonc
{
  "profiles": {
    "opencode-go": {
      "description": "A set of free OpenCode models",
      "color": "#7aa2f7",
      "model": "opencode-go/mimo-v2.6#medium",
      "agents": {
        "title": { "model": "opencode-go/mimo-v2.6#low" },
        "plan": { "model": "opencode-go/mimo-v2.6#max" },
        "build": { "model": "opencode-go/mimo-v2.6#medium" },
        "explore": { "model": "opencode-go/mimo-v2.6#low" },
        "compaction": { "model": "opencode-go/mimo-v2.6#max" },
        "general": { "model": "opencode-go/mimo-v2.6#medium" },
      },
    },
  },
}
```

Top-level keys:

- `profiles` (required): an object of profile names; it may be empty. The name
  `default` is reserved for restoring the original models and is rejected.
- `extendGlobal` (optional, project file only, default `false`): inherit the
  global profiles; see [Inheritance](#inheritance). Setting it in the global
  file is an error.

Any other top-level key is rejected. The old format, a flat map of profiles
without the `profiles` wrapper, is no longer supported and is rejected with a
hint to wrap it.

Profile keys:

- `description`: shown in the picker.
- `color`: the color of the profile name in the sidebar. Accepts `#rgb`,
  `#rgba`, `#rrggbb`, `#rrggbbaa` or `transparent`; anything else is rejected.
- `model`: the root config model. The `#variant` is stripped because the root
  field does not retain one.
- `agents`: each entry mirrors an `opencode.json` agent. `model` is
  `provider/model#variant`, and any extra fields (e.g. `description`, `mode`)
  pass through to the config unchanged. Agent names are not restricted to the
  six built-ins, so a profile can also create custom agents.

Unknown profile keys are rejected. `description` and `color` belong to the
profile only and are never written to `opencode.jsonc`.

A project profiles file pins models into that project's
`.opencode/opencode.jsonc` (created as `{}` if missing); without one, switching
edits the global `~/.config/opencode/opencode.jsonc`.

## Inheritance

With `"extendGlobal": true`, a project file builds on the global profiles
instead of replacing them:

- The available profiles are the union of both files.
- A project profile with the same name as a global one starts from the global
  entry and overrides it field by field (`description`, `color`, `model`).
- `agents` merge by agent name, then by field inside each agent. A project can
  add a `reviewer` agent, or override only `plan.model`, and inherit
  everything else.
- A missing global file is fine (nothing is inherited). A malformed global file
  is an error, and nothing is written.

```jsonc
// <project>/.opencode/model-profiles.jsonc
{
  "extendGlobal": true,
  "profiles": {
    "openai": {
      "color": "#10a37f",
      "agents": { "plan": { "model": "openai/gpt-6.1-sol#max" } },
    },
  },
}
```

Without `extendGlobal` the global profiles file is never read.

Limitation: there is no "unset" syntax, so a project cannot remove an inherited
profile, agent, or field; it can only override values.

## Usage

- `/profile` — pick a profile from a dialog (`default` plus every profile)
- `/profile <name>` — switch to that profile
- `/profile default` — restore the original models

The active profile is the header of the sidebar's quota section (below),
`Profile: <name>`, with the name in the profile's `color` (or the theme's text
color for `default`, a profile without a color, or an unreadable profiles
file).

## Quota

A collapsible sidebar section, laid out like the host's own sidebar sections,
shows the quota of the provider behind the prompt's selected model:

```text
▼ Profile: opencode-go
Model Provider: OpenCode Go
● 5h 10% · wk 4% · mo 2%
resets in 3d 4h
```

The prompt follows the selected agent, so switching from `build` to `plan`
shows the provider of `plan`'s model. A meter is the theme's success color,
its warning color from 80% and its error color once exhausted; the leading dot
takes the color of the most constrained one. `resets in` counts down to the
reset of the most constrained window. Collapsing the section hides the
provider line. Claude Ultra (recorded by Claude Code as Max on a 20x tier) has
no five-hour window, so its `5h` meter is left out.

| Provider       | Source                                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `claude-agent` | Claude Code's login (macOS Keychain, `Claude Code-credentials`), `api.anthropic.com/api/oauth/usage`                                                                     |
| `anthropic`    | Same endpoint when signed in with OAuth; with an API key, the per-minute rate limits (see below)                                                                         |
| `opencode-go`  | The provider's own API key, `opencode.ai/zen/go/v1/usage` (OpenCode's own source): 5h, weekly, monthly                                                                   |
| `opencode`     | OpenCode's `experimental.usage.limits`: the Console budgets that cover the provider                                                                                      |
| `google`       | `antigravity-*` models only: the Google OAuth token (or `antigravity-accounts.json` pool), Antigravity's `retrieveUserQuotaSummary` / `fetchAvailableModels` (see below) |

OpenCode Go is read by the server half with the Go API key, so it needs no
Console sign-in. OpenCode's `experimental.usage.limits` returns Zen budgets
only when its `opencode` integration is signed in to the OpenCode Console (the
login carries the workspace ID); otherwise the line shows `sign in to Console`,
and a Zen provider no budget covers shows `no budget`. Any other provider
(including `google` with a native Gemini model) shows `n/a`, and a failed
lookup shows `unavailable`.

Antigravity models (`google/antigravity-*`, served by `opencode-antigravity-auth`)
are read using the `google` integration's OAuth token when connected, or
otherwise from `opencode-antigravity-auth`'s `~/.config/opencode/antigravity-accounts.json`
account pool (with the TUI falling back to the pool reader if an older server
half is still running). They query `daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary`
for the selected model's quota pool (`Gemini` vs `Claude and GPT`) and display
its `5h` and `7d` windows, falling back to `fetchAvailableModels` (`5h` only)
when the summary endpoint returns no buckets. Antigravity models share a cache
entry per pool, kept apart from native Google models. Without an OAuth sign-in
or pool account the line shows `Antigravity OAuth`.

An Anthropic API key has no quota, only per-minute rate limits. The server
half reads them from the `anthropic-ratelimit-*` headers of each Anthropic
response and shows the latest as `req` (requests), `in` and `out` (input and
output tokens); a window past its reset counts as empty. Until the first
Anthropic request the line shows `no requests yet`. Any other provider
(including a native `google` model) connected with an API key shows `API key`.

The Anthropic usage endpoint is undocumented and may change. Claude Code's
login is read by the TUI itself, since it needs nothing from OpenCode.
OpenCode credentials (including the Go key) and the rate-limit headers stay in
the server half (`index.ts`), which exposes one RPC, `model-profiles.quota`;
the TUI only receives percentages and reset times from it. The background
service loads that server half once per process: after changing it, run
`opencode service restart` (quitting the TUI does not restart the service).
Until then, server-backed providers show `restart service`. If an older server
half is still loaded, Antigravity shows `unavailable` until restart because its
RPC schema does not accept `modelID` yet.
The quota is refreshed when the provider changes, after each finished turn (at
most every 15 seconds) and every minute. Anthropic rate-limits its usage
endpoint for generic clients, so requests send Claude Code's User-Agent
(`claude-code/2.1.0`), and the `claude-agent` answer is cached in
`~/.cache/opencode-model-profiles/claude-agent-usage.json` and shared by every
open TUI: one request per 5 minutes at most, and after an HTTP 429 none for 15
minutes, keeping the last known meters (or showing `rate limited` when there
are none).

## Behavior

- Before the first switch away from `default`, the current root model and all
  agent entries are snapshotted (per config file) so `default` can restore
  them exactly — including dropping agents a profile created.
- Editing the config only affects model _resolution_; an already-running
  session keeps its own pinned model. After writing the config, the plugin
  also calls `session.switchModel` for the session you are currently in, using
  that profile's model for the session's active agent (falling back to the
  profile's root `model`). If the route is not a session, or the profile
  defines no usable model, only the config is written. A failed session update
  is reported as an error toast but never rolls back the config write.
- A profile only sets what it defines. A root model or an agent's `model` that
  is present in the target config but absent from the profile is removed, so
  that agent falls back to OpenCode's defaults (the agent entry itself is kept,
  e.g. `"build": {}`). Other fields of an agent entry are left alone unless the
  profile sets them.
- Edits are surgical (`jsonc-parser`), so comments and formatting in
  `opencode.json(c)` survive. OpenCode reloads the config automatically; no
  restart needed.
- Validation happens before any write: an unknown profile or a malformed
  profiles file (project or, with `extendGlobal`, global) leaves the config
  untouched, and the error toast names the offending file.

Local profiles only edit the local config. If an agent's slot is removed
locally while the global config still defines it, the global value applies
(that is the correct override semantics: a local profiles file overrides, the
global config remains the source of truth).

## Loading

`opencode.jsonc` registers this package directory under `plugins`. `index.ts`
is the server half (the quota RPC); exporting `./tui` beside it makes OpenCode
load the terminal plugin too:

```json
{
  "plugins": ["~/Projects/dotfiles/tools/opencode/model-profiles"]
}
```

## Development

```bash
pnpm install
pnpm test
pnpm typecheck
```
