# Skills

Right after OpenCode's own MCP section, the skills of the session's folder and
their state in the session, drawn like the MCP section, as
[opencode-skills-tui](https://github.com/aihaipeng/opencode-skills-tui) lists
them:

```text
▼ Skills
• deck                         ~1.2k
• agent-browser                 ~658
• frontend-design              ~2.4k
• find-bugs              ~727 Loading
• Browser                      ~4.3k
```

The state shows in the dot and the name, with a word only for a load under way
or failed:

| State     | Looks like              | Meaning                                                                  |
| --------- | ----------------------- | ------------------------------------------------------------------------ |
| Loaded    | green dot, bold name    | Loaded in the session: by the model, run by you, or attached to a prompt |
| Loading   | yellow dot, `Loading`   | The model's call to load it is still running                             |
| Error     | red dot, `Error` in red | Its latest load failed, and it never loaded                              |
| Available | grey dot, plain name    | Offered to the model, which loads it when a task matches                 |
| Manual    | grey dot, dim name      | Not offered to the model (see below)                                     |

On the right, each skill has about how many tokens loading it adds to the
context: its text, wrapped as the skill tool hands it to the model, at about 4
bytes of UTF-8 a token. It leaves out the list of the skill's files the tool
adds, and the model's own tokenizer may count differently. A skill loaded in
the session that the folder no longer has gets none, and so does one whose text
OpenCode loads only when it is (an MCP server's skill).

A skill is Manual when it has no description or sets `autoinvoke: false`: the
model loads it only when you ask for it. It is Manual too when a permission
rule of the session's agent (the default agent when the session names none) or
of the session denies it, the last matching rule winning: then the model cannot
load it at all, and only you can run it. Loaded skills come first, then
Available, then Manual, each by name; a skill loaded in the session that the
folder no longer has stays, under its ID.

OpenCode keeps no list of loaded skills, so the section reads the session's
messages: the ones OpenCode holds, and once per session older pages back to the
last finished compaction (at most 4,000 messages), tried again 30 seconds after
a failed read. A finished compaction starts over, since it may have summarised
a skill's instructions away. As MCP's, a list of two skills or fewer is always
open; closed, the header counts them (`Skills (2 loaded, 19 available)`).
