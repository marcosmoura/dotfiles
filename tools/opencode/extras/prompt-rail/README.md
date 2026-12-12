# Prompt rail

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

Like the message times (`../message-timestamp`), this reads the TUI's render
tree, which is not public API: if an OpenCode update changes it, a warning says
the rail stopped following the transcript; the list of prompts stays, but no
prompt is marked and a click does nothing.
