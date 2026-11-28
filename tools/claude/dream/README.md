# dream

Claude Code plugin that consolidates auto memory (`~/.claude/projects/<project>/memory/`) in the
background and waits for approval before anything changes. Loaded from this folder through the
`dotfiles` marketplace and enabled as `dream@dotfiles` in `home/.claude/settings.json`.

A TypeScript port, for Claude Code only, of [Ariiima/agent-dream](https://github.com/Ariiima/agent-dream)
at commit `8243798165bc65c2969b924ba4369f4ede203fc4` (MIT, see `LICENSE`). `skills/dream/SKILL.md`
is upstream's, pointed at this CLI; `hooks/hooks.json` replaces what upstream's `install.py`
writes into `settings.json`.

A dream starts after a session ends when 24 hours and 3 sessions have passed since the last one.
It runs `claude -p` on Opus at high effort, allowed to edit only a git worktree of the memory
folder. Override with `DREAM_CLAUDE_MODEL`, `DREAM_CLAUDE_EFFORT`, `DREAM_MIN_HOURS` and
`DREAM_MIN_SESSIONS` (set them in the `env` block of `home/.claude/settings.json`). The log is
`~/.cache/dream/<id>/dream.log`.

Run `/dream:dream` for a dream now. Undo an approved one with `git revert` in the memory folder.

## Layout

The hooks run `src/cli.ts` with Bun, found on PATH or at `~/.bun/bin/bun`. It has no runtime
dependencies: `bun install` only brings the test and typecheck tools. Claude Code copies this folder
into its plugin cache on a version bump, `node_modules` included, so delete that first.

| File              | Purpose                                                           |
| ----------------- | ----------------------------------------------------------------- |
| `src/cli.ts`      | Commands (`bun src/cli.ts --help`) and the interactive `start`    |
| `src/hooks.ts`    | SessionStart review notice, SessionEnd gate and background launch |
| `src/run.ts`      | The headless run: `claude -p`, timeout, stopping it on a signal   |
| `src/memory.ts`   | The git side: prepare, park, status, apply                        |
| `src/sessions.ts` | Reads Claude Code transcripts and writes the session digests      |
| `src/lock.ts`     | One dream per memory folder                                       |
| `src/config.ts`   | Paths, settings and constants                                     |

```bash
bun install
bun test
bun run typecheck
```
