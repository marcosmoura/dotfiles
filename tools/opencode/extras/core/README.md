# Core

What more than one of the extras plugins uses, as the workspace package
`@dotfiles/opencode-extras-core`. A plugin that needs it lists it under
`dependencies` (`workspace:*`), and pnpm links it into the plugin's
`node_modules`, where OpenCode's loader finds it.

| Export                                    | Used by                |
| ----------------------------------------- | ---------------------- |
| `text`: `cells`, `shorten` (sidebar text) | prompt-rail, subagents |

It is not a plugin and is not listed in `opencode.jsonc`.
