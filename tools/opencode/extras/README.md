# OpenCode extras

Local OpenCode V2 plugins for personal additions to OpenCode, one per
directory, each self-contained and listed in `opencode.jsonc` on its own:

| Plugin                                             | Id                                  | What it adds                                                       |
| -------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------ |
| [`skills`](skills/README.md)                       | `dotfiles.extras.skills`            | Sidebar: the skills, which ones the session loaded, and their cost |
| [`provider`](provider/README.md)                   | `dotfiles.extras.provider`          | Sidebar: the selected model's provider, answer speed and quota     |
| [`prompt-rail`](prompt-rail/README.md)             | `dotfiles.extras.prompt-rail`       | Sidebar: a rail of the session's prompts that jumps the transcript |
| [`subagents`](subagents/README.md)                 | `dotfiles.extras.subagents`         | Sidebar: the session's subagents on a shared timeline              |
| [`message-timestamp`](message-timestamp/README.md) | `dotfiles.extras.message-timestamp` | Times on the transcript's messages                                 |

[`core`](core/README.md) holds what more than one of them uses; it is a
workspace package, not a plugin.

## Loading

Each plugin directory has a `package.json` whose `.` export is the server half
and `./tui` the terminal half. OpenCode requires a server half of every plugin
in `opencode.jsonc`, so the ones with nothing to do on the server export a
no-op; only `provider`'s registers something (the quota RPC).

```jsonc
"plugins": [
  "~/Projects/dotfiles/tools/opencode/agy",
  "@dukelog/opencode-watchdog@latest",
  "~/Projects/dotfiles/tools/opencode/extras/skills",
  "@cortexkit/opencode-magic-context",
  "~/Projects/dotfiles/tools/opencode/extras/provider",
  "~/Projects/dotfiles/tools/opencode/extras/prompt-rail",
  "~/Projects/dotfiles/tools/opencode/extras/subagents",
  "~/Projects/dotfiles/tools/opencode/extras/message-timestamp",
],
```

OpenCode orders the sidebar's sections by plugin, in the order `plugins` lists
them, after its own (MCP among them). So `skills` comes before Magic Context,
whose Context section follows, and the other sections after it. The watchdog,
listed before `skills`, adds no section. A plugin listed only in `cli.json`
loads after every one in `opencode.jsonc`, so that would not do.

The plugin list comes from the background service: a new or removed entry
shows after `opencode service restart` (or `/reload`). A change to a terminal
half shows after quitting and reopening the TUI (`/reload` does not reload it);
a change to a server half needs `opencode service restart`.

## Development

One pnpm workspace for all of them (`pnpm-workspace.yaml`), with the shared
dev tools in the root `package.json`:

```bash
pnpm install
pnpm test
pnpm typecheck
```
