# OpenCode Antigravity bridge

Local OpenCode V2 server plugin that adds an `agy` provider. A model such as
`agy/gemini-4-neon#high` runs the official Antigravity CLI over the
[Agent Client Protocol](https://agentclientprotocol.com) (`agy acp`), so the
turn counts against the plan `agy` is signed in with.

It is built to stay inside the Antigravity terms; see
[Terms of service](#terms-of-service) for what that rests on.

## Setup

Install the Antigravity CLI and sign in once, in a terminal:

```bash
agy acp --login
```

List the plugin first in `plugins`, before Magic Context and any other plugin
that rewrites messages, so that it reads each prompt as you typed it:

```jsonc
{
  "plugins": [
    "~/Projects/dotfiles/tools/opencode/agy",
    // ...the others
  ],
}
```

Then pick a model under **Antigravity** in `/models`. The list comes from
`agy models`, narrowed to what agy offers in a session; thinking levels are
variants (`#low`, `#medium`, `#high`, `#xhigh`). Without a variant, agy uses
the level a new session starts with.

Plugin options, both optional:

| Option    | Default | Meaning                                                 |
| --------- | ------- | ------------------------------------------------------- |
| `command` | `agy`   | Path to the `agy` binary, when it is not on `PATH`.     |
| `sandbox` | `false` | Start `agy acp --sandbox` (agy's own terminal sandbox). |

`command` is run as it is: point it only at the official binary. No other
`agy acp` flag can be passed. Several of them (another endpoint, another user
agent, no permission prompts) would break the terms.

## How it works

agy does the work, and OpenCode shows it.

- Each OpenCode session gets its own `agy acp` server and agy session. The
  server is stopped after five unused minutes; the session is resumed by the
  next prompt, also after a restart. A session that moves to another directory
  starts a new agy session there.
- Only submitted prompts are sent: what you type, or the task an agent gives a
  subagent that runs on an agy model. Prompts that arrive while agy is busy go
  out together as its next turn. OpenCode's system prompt, tools, MCP servers,
  skills and earlier conversation are not sent: agy uses its own instructions
  (`~/.gemini/AGENTS.md`, rules, skills, MCP servers), its own tools and its
  own history.
- agy's replies, thinking, plan and tool calls stream into the session. Tool
  calls appear under agy's tool names, already executed.
- OpenCode's `plan` agent runs agy in its plan mode; every other agent, the
  read-only ones included, runs it in its default mode.

## Permissions

When agy asks for permission, OpenCode's rules decide, as they would for
OpenCode's own tools:

- A command line is a `shell` action, checked command by command, so a rule
  such as `sudo *` also catches `cd /tmp && sudo x`.
- A file change is an `edit` action and a file read a `read` action on its
  paths. A path outside the session's directory is checked as an
  `external_directory` first.
- A request that does not say what it touches, or a command line with
  substitutions, subshells or control flow, cannot be matched against rules.
  It is an `agy` action, and you are always asked about it.

Denying a request lets agy go on without the action. Rejecting it without a
reason ends the turn, and a reason you give is not passed on to agy.

agy only asks where its own
[permission settings](https://antigravity.google/docs/permissions) say so. It
reads files in the workspace without asking, so an OpenCode `read` deny rule
never sees those reads. Rules that must hold for agy belong on agy's side:

- `permissions.deny` in `~/.gemini/antigravity-cli/settings.json` for whole
  paths such as `~/.ssh`.
- The `env-guard` hook (`~/.gemini/antigravity-cli/env-guard.sh`, registered by
  `mise run agents`) for `.env` files, which agy's path rules cannot express.
  It denies reading `*.env` and `*.env.*` and makes agy ask before a shell
  command that mentions one.

## What is refused

Each of these ends with an error in the session, and nothing is sent to agy:

- A request with no submitted prompt: only a reminder or notice that OpenCode
  or another plugin added (a finished subagent's result, for one), or a turn
  that continues by itself. When such a message arrives together with a
  prompt, the prompt is sent and the message is left out.
- A message that was already sent. Type it again to resend it.
- A model or thinking level that agy does not offer in the session.
- Titles, compaction and one-off generation. Keep `agents.title` and
  `agents.compaction` on another provider. A session whose title model is agy
  is named after its first message, without asking agy.

A prompt that another plugin or an automation submits through OpenCode's normal
prompt entry looks the same as one you typed, and is sent.

## Limits

- agy only knows what was said to it. Switch to an agy model in the middle of
  a session and it starts without the earlier conversation; the same happens
  when its saved session can no longer be resumed.
- Undoing or forking in OpenCode does not rewind agy: its session keeps
  everything it was told, and a fork starts a new agy session.
- agy compacts its own context. `/compact` only affects what OpenCode stores.
- A failed turn is not retried, because agy may already have changed files.
- Stopping a turn asks agy to cancel. If it does not confirm within ten
  seconds, that session's server is stopped.
- OpenCode's own tools (subagents, todo list, web search) are not available to
  agy models.
- The context meter shows the context size agy reports, not billed tokens.

## Terms of service

The plugin is built on the written terms, as read on 2026-12-06. Read them
again before you change how it works.

Section 6 of the
[Antigravity Additional Terms](https://antigravity.google/terms), repeated in
the [FAQ](https://antigravity.google/docs/faq/), forbids:

- using Antigravity credentials "directly within third-party software, tools,
  or services outside the official Antigravity runtime";
- "modifying or bypassing the Antigravity runtime, or repurposing the
  Antigravity harness to act as a raw model proxy for an external agent loop or
  inference backend";
- "sharing, pooling, or reselling individual entitlements across multiple
  users".

It permits "running the unmodified Antigravity harness through its supported
interfaces—such as wrapping it with a third-party user interface (e.g., via
agent client protocol), calling it as a tool or subagent from another harness".
A violation "may result in suspension of your Antigravity access with an appeal
path".

| The terms                       | What the plugin does                                                              |
| ------------------------------- | --------------------------------------------------------------------------------- |
| No credentials outside agy      | Starts `agy acp` and `agy models`; no network or token code.                      |
| Unmodified harness              | Runs `agy` as installed, with only `acp` and optionally `--sandbox`.              |
| Supported interface             | Speaks ACP to `agy acp` and identifies itself as `opencode-agy`.                  |
| Not a raw model proxy           | agy runs its own loop and tools; OpenCode's system prompt and tools are not sent. |
| No bare inference               | Titles, compaction and one-off generation are refused.                            |
| A third-party UI, or a subagent | A turn is a prompt you typed, or a subagent's task.                               |
| One user's entitlement          | One login, on this machine, for whoever runs OpenCode.                            |

Three guards go beyond the terms, for safety: a message is not sent twice (agy
could repeat its actions), a failed turn is not retried, and messages that
OpenCode or a plugin adds by itself are not forwarded (they would start turns
nobody asked for).

One thing is deliberately left out although the terms do not mention it: the
earlier conversation is not replayed to agy when it joins a session midway. A
[reply on Google's forum](https://discuss.ai.google.dev/t/202970) from
2026-11-20, before section 6 was rewritten, named "replayed cross-model
context" as not allowed on personal logins. That reply is not part of the
terms and the forum does not mark its author as staff. It is noted here as
background, not as a rule.

Two more items of the terms concern how you use agy, not this plugin:

- Item 5: Google uses your interactions "to evaluate, develop, and improve"
  its products unless you change that in agy's settings.
- Item 8: with "a third party or open source model as your main agent model,
  you will be subject to the terms of that model".

Do not add code here that:

- calls Google endpoints, or reads or stores agy's credentials;
- passes OpenCode's system prompt or tools to agy, or serves titles,
  compaction or one-off generation through it;
- passes `agy acp` flags that change its endpoint, identity or permission
  prompts, or changes how the client identifies itself.

## Development

```bash
pnpm install
pnpm test
pnpm typecheck
```

The shared OpenCode service keeps the loaded copy of this plugin, so a source
change needs `opencode service restart`. To try a change without it, run
`opencode run --standalone --model agy/<model> "<prompt>"`.
