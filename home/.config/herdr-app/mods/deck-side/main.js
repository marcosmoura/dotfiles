import { h_flex, v_flex, ScrollHandle } from 'gpui-base';
import { View, div, svg } from 'gpui-kit';
import {
  checking,
  layout,
  layoutOptions,
  nextCommand,
  openOverlay,
  panes,
  props,
  run,
  shared,
  spaces,
  theme,
  updates,
  window,
} from 'herdr';

import { SidebarMenu, icon } from './menus.js';
import {
  SIDEBAR,
  DEFAULT_SIDEBAR_WIDTH,
  expanded,
  findNode,
  sidebarMode,
  rememberWidth,
  toggleSidebar,
} from './sidebar.js';
import { SpaceList } from './spaces.js';

// Split panes are cards (the Pane gaps option): give them the same room above and below as
// between them. A single or zoomed pane keeps the terminal flush with the window's edges.
function syncSplitPadding(root) {
  const gaps = layoutOptions().pane_gaps;
  const tab = spaces()
    .find((s) => s.active)
    ?.tabs?.find((c) => c.active);
  const split = Boolean(tab) && !tab.zoomed && panes().filter((p) => p.tab === tab.id).length > 1;
  const px = split && gaps && gaps !== 'off' ? Number(gaps) : 0;
  for (const id of ['work-top', 'work-bottom']) {
    const row = findNode(root, id);
    if (!row) {
      continue;
    }
    if (px && row.size?.px !== px) {
      run('layout.resize', { id, px });
    }
    if (Boolean(px) === Boolean(row.hidden)) {
      run(px ? 'layout.show' : 'layout.hide', { id });
    }
  }
}

// Agents started by keys.json's `deck-side.<name>` commands, in the shown space's root folder.
const AGENT_KEYS = new Map([
  ['claude', ['claude']],
  ['opencode', ['opencode']],
  ['antigravity', ['agy']],
]);

function startAgent(name) {
  const argv = AGENT_KEYS.get(name);
  const space = spaces().find((s) => s.active);
  if (!argv || !space) {
    return;
  }
  // An empty folder means the machine's home; leave it to Herdr's default then.
  run('tab.new', { space: space.id, folder: space.folder || undefined, argv });
}

export default class DeckSide extends View {
  init(_props, cx) {
    const options = props();
    if (options?.menu) {
      this.menu = new SidebarMenu(options, cx);
      return;
    }
    this.part = options?.part ?? 'spaces';
    // Only the top row's copy listens for key commands. Using `cx` each round lets a hot
    // reload end the old loop; a failing command must not end it.
    if (this.part === 'top' && !checking()) {
      cx.spawn(async (cx) => {
        for (;;) {
          const name = await nextCommand();
          try {
            startAgent(name);
          } catch (e) {
            console.log(`deck-side: ${name} failed: ${e}`);
          }
          cx.notify();
        }
      });
    }
    const persist = !checking();
    if (this.part === 'spaces') {
      this.spaces = new SpaceList(cx, persist);
      this.scroll = ScrollHandle.new();
    }
  }

  button(t, id, glyph, label, action) {
    return h_flex()
      .id(id)
      .size(26)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(7)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .cursor_pointer()
      .tooltip(label)
      .on_mouse_down('left', (_e, cx) => cx.stop_propagation())
      .on_click(action)
      .child(icon(glyph, 15));
  }

  // macOS draws its window buttons over the sidebar's top row.
  lightsOnTop() {
    const w = window();
    return w?.platform === 'macos' && !w.fullscreen && w.titlebar === 'none';
  }

  top(t, narrow, mac) {
    const label = narrow
      ? 'Expand sidebar'
      : sidebarMode() === 'hide'
        ? 'Hide sidebar'
        : 'Fold sidebar';
    const toggle = this.button(t, 'sheet-sidebar-toggle', 'sidebar', label, toggleSidebar);
    const hasLights = mac && !window()?.fullscreen;
    if (narrow) {
      // Under the window buttons the rail's expand button is in the footer instead.
      const rail = h_flex().size_full().justify_center();
      return this.lightsOnTop() ? rail : rail.pt(11).items_center().child(toggle);
    }

    return h_flex()
      .size_full()
      .pt(11)
      .pl(hasLights ? 0 : 10)
      .pr(8)
      .gap(3)
      .items_center()
      .justify_end()
      .child(toggle);
  }

  heading(t, title) {
    return h_flex()
      .h(30)
      .flex_none()
      .px(8)
      .items_center()
      .justify_between()
      .text_size(11.5)
      .font_medium()
      .text_color(t.dim)
      .child(title);
  }

  footer(t, narrow) {
    const machine = spaces().find((s) => s.active)?.machine ?? null;
    const label = machine ?? 'This computer';
    const openMachines = () =>
      openOverlay({
        mod: 'deck-side',
        kind: 'popup',
        width: 220,
        height: 320,
        props: { menu: 'machines' },
      });
    const { app, mode } = updates();
    const settings = this.button(t, 'sheet-settings', 'settings', 'Settings', () =>
      run('app.settings'),
    )
      .relative()
      .when(Boolean(app.ready || (app.available && !(mode === 'auto' && app.downloading))), (el) =>
        el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(t.accent)),
      );
    if (narrow) {
      return h_flex()
        .size_full()
        .items_center()
        .justify_center()
        .child(
          this.button(t, 'sheet-machines', machine ? 'server' : 'monitor', label, openMachines).w(
            22,
          ),
        )
        .child(settings.w(22))
        .when(this.lightsOnTop(), (el) =>
          el.child(
            this.button(t, 'sheet-sidebar-expand', 'sidebar', 'Expand sidebar', toggleSidebar).w(
              22,
            ),
          ),
        );
    }

    // deck's bottom line: "+ New" (a tab in this space) on the left; the panels the tab bar
    // used to hold (Files, Changes) and Settings on the right.
    const enabled = shared('workspace.panels') ?? ['files', 'changes'];
    const root = layout(),
      panel = findNode(root, 'panel'),
      body = findNode(root, 'panel-body');
    const panelButton = (id, label, glyph) => {
      const on = Boolean(panel && !panel.hidden && body?.active === id);
      return h_flex()
        .id(`sheet-panel-${id}`)
        .size(26)
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(7)
        .when(on, (el) => el.bg(t.selected))
        .text_color(on ? t.foreground : t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .cursor_pointer()
        .tooltip(label)
        .on_click(() => {
          if (on) {
            run('layout.hide', { id: 'panel' });
            return;
          }
          run('layout.select', { stack: 'panel-body', child: id });
          run('layout.show', { id: 'panel' });
        })
        .child(svg(glyph).size(14));
    };
    return h_flex()
      .size_full()
      .px(8)
      .items_center()
      .justify_between()
      .child(
        h_flex()
          .id('sheet-new-tab')
          .h(26)
          .px(8)
          .gap(6)
          .items_center()
          .rounded(7)
          .text_size(14)
          .text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .cursor_pointer()
          // The new menu for the shown space, starting in its folder (see deck-new-menu).
          .on_click(() =>
            openOverlay({
              mod: 'deck-new-menu',
              kind: 'popup',
              width: 250,
              height: 512,
              props: { space: spaces().find((sp) => sp.active)?.id },
            }),
          )
          .child(icon('plus', 14))
          .child('New'),
      )
      .child(
        h_flex()
          .gap(2)
          .items_center()
          .when(enabled.includes('files'), (el) =>
            el.child(panelButton('files', 'Files', 'mods/files/file.svg')),
          )
          .when(enabled.includes('changes'), (el) =>
            el.child(panelButton('changes', 'Changes', 'mods/changes/changes.svg')),
          )
          .child(
            this.button(t, 'sheet-machines', machine ? 'server' : 'monitor', label, openMachines),
          )
          .child(settings),
      );
  }

  revealSpace() {
    if (this.spaces.activeAt >= 0) {
      this.scroll.scroll_to_item(this.spaces.activeAt);
    }
  }

  cancelSpaceDrag(cx) {
    if (this.spaces.pressed === null) {
      return;
    }
    this.spaces.pressed = this.spaces.over = null;
    cx.notify();
  }

  spaceList(t, narrow) {
    const allSpaces = spaces();
    const spaceRows = this.spaces.rows(t, narrow, allSpaces);
    const active = allSpaces.find((s) => s.active)?.id;
    if (
      active !== this.revealed ||
      this.spaces.activeAt !== this.revealedAt ||
      this.narrow !== narrow
    ) {
      this.revealed = active;
      this.revealedAt = this.spaces.activeAt;
      this.narrow = narrow;
      this.revealSpace();
    }
    return v_flex()
      .size_full()
      .min_h(0)
      .text_size(15)
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== 'left') {
          this.cancelSpaceDrag(cx);
        }
      })
      .when(narrow, (el) =>
        el.child(
          this.heading(t, '')
            .justify_center()
            .px(0)
            .child(this.button(t, 'sheet-new-space', 'plus', 'New space', () => run('space.new'))),
        ),
      )
      .child(
        v_flex()
          .id('sheet-spaces')
          .flex_1()
          .min_h(0)
          .pt(narrow ? 0 : 6)
          .px(narrow ? 0 : 8)
          .overflow_y_scrollbar()
          .mode('hover')
          .track_scroll(this.scroll)
          .on_size_change((_size, cx) => {
            if (this.spaces.activeAt < 0) {
              return;
            }
            this.revealSpace();
            cx.notify();
          })
          .on_mouse_up('left', (_e, cx) => this.cancelSpaceDrag(cx))
          .children(spaceRows),
      );
  }

  render() {
    const t = theme();
    if (this.menu) {
      return this.menu.render(t);
    }
    const root = layout();
    const node = findNode(root, SIDEBAR.id);
    const width = node?.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    const narrow = !expanded(width);
    if (this.part === 'top') {
      rememberWidth(root, node);
      syncSplitPadding(root);
    }
    switch (this.part) {
      case 'top':
        return this.top(t, narrow, window()?.platform === 'macos');
      case 'foot':
        return this.footer(t, narrow);
      default:
        return this.spaces ? this.spaceList(t, narrow) : div().size_full();
    }
  }
}
