# Subagents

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
