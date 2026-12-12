# Message times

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
