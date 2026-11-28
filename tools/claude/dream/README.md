# dream

Claude Code plugin that consolidates auto memory (`~/.claude/projects/<project>/memory/`) in the
background and waits for approval before anything changes. Loaded from this folder through the
`dotfiles` marketplace and enabled as `dream@dotfiles` in `home/.claude/settings.json`.

Vendored from [Ariiima/agent-dream](https://github.com/Ariiima/agent-dream) at commit
`8243798165bc65c2969b924ba4369f4ede203fc4` (MIT, see `LICENSE`), Claude Code part only.

- `skills/dream/dream.py` is the upstream `skill/dream.py`, unchanged (git blob
  `b77e5080764ffad47ccf3c0662a13396872a4e7b`; check with `git hash-object`).
- `skills/dream/SKILL.md` is the upstream file with one edit: `DREAM` points at
  `${CLAUDE_PLUGIN_ROOT}/skills/dream/dream.py` instead of `~/.agents/skills/dream/dream.py`.
- `hooks/hooks.json` replaces what upstream's `install.py` writes into `settings.json`.

A dream starts after a session ends when 24 hours and 3 sessions have passed since the last one.
It runs `claude -p` on Opus at high effort. Override with `DREAM_CLAUDE_MODEL`,
`DREAM_CLAUDE_EFFORT`, `DREAM_MIN_HOURS` and `DREAM_MIN_SESSIONS` (set them in the `env` block of
`home/.claude/settings.json`). The log is `~/.cache/dream/<id>/dream.log`.

Run `/dream:dream` for a dream now. Undo an approved one with `git revert` in the memory folder.
