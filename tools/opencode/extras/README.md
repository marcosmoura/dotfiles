# OpenCode extras

Local OpenCode V2 plugin for personal additions to OpenCode. So far it adds
three sections to the session sidebar (the provider behind the selected model
with its quota, a rail of the session's prompts, and the session's subagents)
and times on the session transcript's messages.

## Provider

A collapsible sidebar section, laid out like the host's own sidebar sections,
shows the provider behind the prompt's selected model and its quota:

```text
▼ Provider
Claude Agent
5h 29% · 7d 72% · Fable 30%
resets Dec 12 at 10am
```

The prompt follows the selected agent, so switching from `build` to `plan`
shows the provider of `plan`'s model. A meter is the theme's success color, its
warning color from 70% and its error color once exhausted. `resets` gives the local time the
most constrained window resets. Collapsed, the section shows only its header.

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
the server half (`index.ts`), which exposes one RPC, `dotfiles-extras.quota`;
the TUI only receives percentages and reset times from it. The background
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

## Prompts

A rail of the prompts you sent in the session, as
[prompt-rail](https://github.com/oikon48/prompt-rail) draws one for Claude Code,
followed by the prompts waiting for the running turn:

```text
▼ Prompts 4 · 1 queued
─ commit everything still
━ also, remove these 3 files from th…
─ and format again
─ commit all the files now
◌ then push it
```

A thick tick marks the prompt being read: the newest one whose own row has
come into the top half of the transcript's view, or anywhere into it once the
view is at the bottom; without one, the prompt whose turn holds the topmost
row in view. A click on a prompt takes the transcript there, and the prompt
keeps the tick until the view moves. A prompt whose row is mounted is scrolled
to at once. OpenCode mounts only the rows near the view, so for one that is not
the rail first takes OpenCode's own step to the previous or next prompt, which
mounts every row; OpenCode's prompt keys carry on from where its last step
left them. Scrolling during a jump ends it. A jump that moves the view leaves
the bottom, as OpenCode's own does; OpenCode decides when the view follows new
output again, as after its own prompt keys.

Opened, the rail is a window of eight prompts around the one being read (the
newest when none is), with `+N earlier` and `+N later` for the rest; closed, it
is that one alone, with the count of waiting prompts in the header. A prompt is
its text on one line, shortened to the sidebar's width. The rail lists the
prompts OpenCode has loaded, oldest first; older ones join it as the
transcript loads them. Prompts an undo went back over, and ones with images
only, are left out. A waiting prompt (`◌`), queued for the end of the running
turn or steering it, is not in the transcript yet, so a click on it does
nothing.

Like the message times, this reads the TUI's render tree, which is not public
API: if an OpenCode update changes it, a warning says the rail stopped
following the transcript; the list of prompts stays, but no prompt is marked
and a click does nothing.

## Subagents

Every subagent of the session, three lines each: its status, number, title and
clock; its agent, model and variant, with how full its context is; its run on
a time axis the listed subagents share.

```text
▼ Subagents
⠋ 37: full gate after 19           22:07
  validator · Sonnet 5.5 · low       91K
  ··································───

✓ 36: 19 review                     1:19
  reviewer · Opus 5.5 · high        234K
  ·······················─··········
                30 more…
```

Running subagents come first, earliest start first, with a spinner in the
theme's primary hue. After a blank line come the finished ones, newest first.
The list holds five, but every running subagent is listed even past five;
`N more…` lists the rest. A subagent another one spawned is indented under it.
A click on an entry opens its session.

OpenCode hides the whole sidebar on a subagent's own session (any session with
a parent), so the section shows only from the root session.

## Message times

Each user message gets the time it was sent on a line above it, and each
finished answer gets the time it finished at the end of its footer:

```text
  Dec 11, 1:12 PM
  ┃  commit all the files now

     Build · Opus 5.5 · 6.6s · 2241.0 tok/s · 1:12 PM
```

A time from today is the time alone, in the system's locale; another day adds
the date, and another year the year. An answer still running shows no finish
time, and a turn of several steps shows when its last step finished. A user
message with no text (images only) gets no time: OpenCode gives its row no ID
to find it by.

OpenCode has no plugin slot inside the transcript, so this works on the TUI's
render tree, which is not public API (checked against OpenCode 2.5.0). The
plugin finds the rows by the IDs OpenCode gives them, only adds nodes of its
own, adds them again when OpenCode remounts a row, and takes them all away when
it is unloaded. OpenCode draws with its
own copy of OpenTUI, so the new nodes are made with classes taken from nodes
already on screen. If an OpenCode update changes the tree, a warning says the
times are off and they stay off until the TUI restarts.

## Loading

`opencode.jsonc` registers this package directory under `plugins`. `index.ts`
is the server half (the quota RPC); exporting `./tui` beside it makes OpenCode
load the terminal plugin too:

```json
{
  "plugins": ["~/Projects/dotfiles/tools/opencode/extras"]
}
```

A change to the terminal half shows after quitting and reopening the TUI
(`/reload` does not reload it); a change to the server half needs
`opencode service restart`.

## Development

```bash
pnpm install
pnpm test
pnpm typecheck
```
