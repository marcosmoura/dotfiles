# Provider

A collapsible sidebar section, laid out like the host's own sidebar sections,
shows the provider behind the prompt's selected model and its quota:

```text
▼ Provider
Claude Agent - 144.3 tok/s
5h 29% · 7d 72% · Fable 30%
resets Dec 12 at 10am
```

The prompt follows the selected agent, so switching from `build` to `plan`
shows the provider of `plan`'s model. A meter is the theme's success color, its
warning color from 70% and its error color once exhausted. `resets` gives the local time the
most constrained window resets. Collapsed, the section is its header, with the
provider in it as MCP's header has its count: `▶ Provider (Claude Agent)`.

The speed after the provider, as
[opencode-token-speed-counter](https://github.com/kxrbx/opencode-token-speed-counter)
shows one, is that of the session's latest answer, whatever model gave it. Once
the answer has streamed it is the number OpenCode's answer footer shows: output
and reasoning tokens over the time each step of the turn streamed, from its
first token. While the answer streams it is an estimate (about 4 characters a
token since its first token), and between the steps of a turn it is the turn's
speed so far.

For Claude the meters come from the `limits` list of the usage reply, which
names exactly the windows the account has: `session` is `5h`, `weekly_all` is
`7d`, and a `weekly_scoped` limit is the weekly one of its model (`Fable`). A
reply without that list falls back to its `five_hour` and `seven_day` windows, leaving
out `5h` for an Ultra subscription; Max is Max at every tier.

| Provider       | Source                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------ |
| `claude-agent` | Claude Code's login (macOS Keychain, `Claude Code-credentials`), `api.anthropic.com/api/oauth/usage`   |
| `anthropic`    | Same endpoint when signed in with OAuth; with an API key, the per-minute rate limits (see below)       |
| `opencode-go`  | The provider's own API key, `opencode.ai/zen/go/v1/usage` (OpenCode's own source): 5h, weekly, monthly |
| `opencode`     | OpenCode's `experimental.usage.limits`: the Console budgets that cover the provider                    |

OpenCode Go is read by the server half with the Go API key, so it needs no
Console sign-in. OpenCode's `experimental.usage.limits` returns Zen budgets
only when its `opencode` integration is signed in to the OpenCode Console (the
login carries the workspace ID); otherwise the line shows `sign in to Console`,
and a Zen provider no budget covers shows `no budget`. Any other provider
(including `google`) shows `n/a`, and a failed
lookup shows `unavailable`.

An Anthropic API key has no quota, only per-minute rate limits. The server
half reads them from the `anthropic-ratelimit-*` headers of each Anthropic
response and shows the latest as `req` (requests), `in` and `out` (input and
output tokens); a window past its reset counts as empty. Until the first
Anthropic request the line shows `no requests yet`. Any other provider
(including `google`) connected with an API key shows `API key`.

For `anthropic`, a line such as `$12.34 spent this month` follows the meters
when an Anthropic Admin API key (`sk-ant-admin...`) is in the login Keychain
under the service `anthropic-admin-key`
(`security add-generic-password -s anthropic-admin-key -a "$USER" -w`). The
TUI reads that key itself and asks Anthropic's cost report for this calendar
month (UTC), at most every 5 minutes; it is not an OpenCode credential, and
only the dollar figure is shown.

The Anthropic usage endpoint is undocumented and may change. Claude Code's
login is read by the TUI itself, since it needs nothing from OpenCode.
OpenCode credentials (including the Go key) and the rate-limit headers stay in
the server half (`index.ts`), which exposes one RPC,
`dotfiles-extras-provider.quota`; the TUI only receives percentages and reset
times from it. The background
service loads that server half once per process: after changing it, run
`opencode service restart` (quitting the TUI does not restart the service).
Until then, server-backed providers show `restart service`.
The quota is refreshed when the provider changes, after each finished turn (at
most every 15 seconds) and every minute. Anthropic rate-limits its usage
endpoint for generic clients, so requests send Claude Code's User-Agent
(`claude-code/2.1.0`), and the `claude-agent` answer is cached in
`~/.cache/opencode-extras/claude-agent-usage.json` and shared by every
open TUI: one request per 5 minutes at most, and after an HTTP 429 none for 15
minutes, keeping the last known meters (or showing `rate limited` when there
are none).
