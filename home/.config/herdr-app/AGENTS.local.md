# Local setup notes

- Active layout is `mocha` (`layouts/mocha.json`), cloned from the shipped `main` layout
  (0.1.21). It is meant to look like deck running in Ghostty (Catppuccin Mocha). Changes from
  `main`:
  - root `title` "Mocha" and `theme` "catppuccin-mocha" (`themes/catppuccin-mocha.json`,
    the same palette as `~/.config/ghostty/themes/catppuccin`; sidebar `chrome` is mantle #181825)
  - no pane header (`main.content.pane.header` removed)
  - no Agents list (the `agents` block removed from `sidebar-lists`)
  - no tab bar (`tabs` removed). `work-top` (window drag) and `work-bottom` are 12px rows,
    hidden by default: deck-side's `syncSplitPadding()` (main.js, run from the `top` part's
    render) shows them, sized to the Pane gaps value, only while the shown tab is split and
    not zoomed, so split cards get room above and below while a single pane stays flush
    (the person asked for both). Their shown/hidden state lands in layouts/.state as clicks.
    With the sidebar hidden ("Hide" sidebar button mode) and no split, nothing drags the
    window.
  - no paddings around the terminal: root `terminal_padding` [0, 0] (main has [6, 18]) and
    no `sheet-right-margin`. What still shows is the grid's leftover (less than a cell,
    Herdr centers the grid) and the program's own margins (OpenCode's sidebar has them).
  - the sidebar blocks use `deck-side` instead of `sheet-side`
  - `sheet` has `corners: null` (square, flush with the window edges); `preview` and the
    `helpers` option (it only drove the removed Agents list) are gone; `veil` is 0.15
  - Pane gaps: settings.json `layouts.mocha.pane_gaps` = "12" (the person's choice; split
    panes become 12px-apart bordered cards). The Changes panel is hidden by a click.
- Terminal metrics follow Ghostty, except weight: font Maple Mono NF 17, `font_weight` 400
  (the person's choice; Ghostty uses 500) and `font_weight_bold` 650 (Ghostty `font-variation(-bold)`; Maple Mono NF has static faces only,
  so 650 resolves to the nearest one), `terminal_line_height` 1.18 (`adjust-cell-height = 18%`),
  `terminal_cell_width` 0.9 (`adjust-cell-width = -1`, 9px cells at 17px).
- Spaces were copied from deck (`deck ls --json`) on 2026-12-12: home, dotfiles, stache,
  self-hosting, life-planner, agent-workflow, deck, budget (tabs: shell, "Dev server",
  "web-accounts-transactions" in budget/.worktrees/web-accounts-transactions). Only shells
  were created; deck's agents and the dev server (`bun run demo`) were not started here.
- `mods/deck-side` is a `mod.clone` of `sheet-side` drawing deck's sidebar. The person tried
  "deck's layout with Herdr's sheet-side styling" and rejected it: keep this deck-styled
  version. Differences from sheet-side:
  - spaces.js `row()`/`tabRow()`: each space is a bold heading (click selects, drag reorders,
    right-click menu, chevron folds; folded shows its tab count and status) with its tabs
    under it (program icon, label as sheet-tabs computes it, spinner/dot for agent status,
    a status line under agent tabs; active tab gets `selected` bg + 2px accent bar; click
    selects, double-click renames, right-click opens the tab menu below). Folds are in
    localStorage `spaces.folded`. Space color dots and git tails are not drawn (the rail
    still shows the marks). The drag-to-reorder target and its accent line are the whole
    block (heading and tabs); only the heading starts a drag. `panes()` is read once per
    render in `grouped()` and passed down.
  - main.js (class `DeckSide`): top row is only the fold toggle (the person removed
    "+ New space"; new spaces come from the "+ New" or right-click menu, cmd-n, or the
    rail's plus button when folded); no search field or "Spaces" heading. Footer: "+ New"
    (`deck-new-menu` for the shown space, so new tabs start in its folder), then the
    Files/Changes panel toggles, the machine switcher and Settings. Folded to a rail under
    macOS window buttons, the expand button is in the rail's footer (the top row is under
    the buttons). Sidebar text is 15px.
  - Right-click on a space opens `mods/deck-new-menu` (a `mod.clone` of `new-menu`) for that
    space: Terminal, the agents, New space, New/Open worktree. The clone takes
    `props.space` and acts on that space instead of the shown one; its New space goes on
    that space's machine. Its `whereIn(space)` passes an explicit `folder` to `tab.new`
    (Terminal and agents) and to the worktree dialogs: the focused terminal's folder if it
    is in that space, else the space's shown tab's, else its first terminal's, else
    `space.folder`. Without it Herdr uses the focused terminal's folder, and after a click
    in the sidebar no terminal is focused, so new tabs opened in home (the person hit this).
    Rename/Close of a space are only on keys now (shift-F2 renames; `space.close` has no
    default key).
  - menus.js: right-click on a tab shows deck's tab menu (deck crates/deck-tui/src/context.rs):
    Rename / Close, numbered on the right; 1-9 pick, j/k or arrows move, Enter, Esc/q close.
    No icons. It is the mod's own (`menu: "tab"`), not the shipped `menu` mod. The terminal
    right-click menu is still Herdr's shipped one.
  - Dead code from sheet-side is gone: agents.js and the Agents list part (the layout has no
    agents block), the search field, git-tail drawing, the space Color/worktree menu. The
    mod files are formatted by the dotfiles repo's oxfmt/oxlint (single quotes, braces).
  - Lost with the tab bar: the restore button when the sidebar is fully hidden (use cmd-b),
    and sheet-tabs' per-space memory of which panel was open.
- Agent keys (keys.json `global`): cmd-shift-o OpenCode, cmd-shift-c Claude Code, cmd-shift-a
  Antigravity CLI (`agy`). They are mod commands (`deck-side.opencode|claude|antigravity`):
  deck-side's `top` copy reads them with `nextCommand()` (main.js `AGENT_KEYS`) and runs
  `tab.new` with the shown space's root `folder`, since a key binding cannot name that folder
  and plain `tab.new` uses the focused terminal's folder. Mod commands reach shown copies only,
  so they do nothing while the sidebar is fully hidden (Sidebar button "Hide"; the current
  "rail" setting keeps the top row shown). Editing keys.json made it ours: new
  default shortcuts from Herdr updates must be added by hand.
- This folder lives in the dotfiles repo (`home/.config/herdr-app`). `.gitignore` there tracks
  only: this file, settings.json, keys.json, layouts/mocha.json, themes/catppuccin-mocha.json,
  mods/deck-side and mods/deck-new-menu (minus their app-written gpui-kit.d.ts and
  jsconfig.json). Everything else is Herdr's (rewritten on start) or its state and caches.
  A new personal layout, theme or mod needs a `!` entry there.
