import { h_flex, v_flex, ScrollHandle } from 'gpui-base';
import { div, svg } from 'gpui-kit';
import { closeOverlay, machines, props, run, spaces } from 'herdr';

import { coreMachines } from './spaces.js';

export function icon(name, size) {
  return svg(`mods/workspace-chrome/${name}.svg`).size(size).flex_none();
}

export class SidebarMenu {
  constructor(options, cx) {
    this.options = options;
    this.at = 0;
    this.focus = cx.focus_handle();
    this.focus.focus();
    if (options.menu === 'tab') {
      return;
    }
    this.scroll = ScrollHandle.new();
    cx.spawn(async (cx) => {
      try {
        this.coreMachines = await coreMachines();
        cx.notify();
      } catch {}
    });
  }

  machines() {
    const close = () => closeOverlay(props().overlay);
    const active = spaces().find((s) => s.active)?.machine ?? null;
    const next = machinesFromSpaces();
    const names = new Set(
      [...machines(), ...(this.coreMachines ?? [])].map((m) => m.name).filter(Boolean),
    );
    for (const remote of [...names].sort()) {
      if (!next.has(remote)) {
        next.set(remote, null);
      }
    }
    return [
      ...[...next].map(([name, space]) => ({
        label: name ?? 'This computer',
        icon: name ? 'server' : 'monitor',
        checked: name === active,
        action: () => {
          close();
          if (space) {
            run('space.select', { id: space.id });
          } else {
            run('space.new', { machine: name ?? '' });
          }
        },
      })),
      {
        label: 'Add machine',
        icon: 'plus',
        action: () => {
          close();
          run('mod.open', { name: 'machine-add' });
        },
      },
      {
        label: 'Manage machines',
        icon: 'settings',
        action: () => {
          close();
          run('app.settings', { section: 'machines' });
        },
      },
    ];
  }

  // deck's tab menu: Rename and Close, each picked by its number as in deck.
  deckItems() {
    const { tab } = this.options;
    const act = (label, fn) => ({
      label,
      action: () => {
        closeOverlay(props().overlay);
        fn();
      },
    });
    return [
      act('Rename', () => run('tab.rename', { id: tab })),
      act('Close', () => run('tab.close', { id: tab })),
    ];
  }

  render(t) {
    const deck = this.options.menu === 'tab';
    const menu = deck ? this.deckItems() : this.machines();
    return v_flex()
      .id('sheet-side-menu')
      .track_focus(this.focus)
      .w_full()
      .min_h(0)
      .p(5)
      .bg(t.popover)
      .text_size(13)
      .when(Boolean(this.scroll) && menu.length > 9, (el) =>
        el.h(300).overflow_y_scrollbar().mode('hover').track_scroll(this.scroll),
      )
      .on_key_down((e, cx) => {
        const digit = deck && /^[1-9]$/.test(e.key) ? Number(e.key) - 1 : -1;
        if (e.key === 'escape' || (deck && e.key === 'q')) {
          closeOverlay(props().overlay);
        } else if (
          e.key === 'up' ||
          e.key === 'down' ||
          (deck && (e.key === 'k' || e.key === 'j'))
        ) {
          const down = e.key === 'down' || e.key === 'j';
          this.at = (this.at + (down ? 1 : menu.length - 1)) % menu.length;
          this.scroll?.scroll_to_item(this.at);
        } else if (e.key === 'enter') {
          menu[this.at]?.action();
        } else if (digit >= 0 && digit < menu.length) {
          menu[digit].action();
        } else {
          return;
        }
        cx.stop_propagation();
        cx.notify();
      })
      .children(
        menu.flatMap((item, i) => {
          const row = h_flex()
            .id(`menu-item-${i}`)
            .h(31)
            .px(deck ? 12 : 8)
            .gap(9)
            .rounded(7)
            .items_center()
            .flex_none()
            .text_color(t.foreground)
            .when(i === this.at, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .cursor_pointer()
            .on_hover((on, cx) => {
              if (on && deck && this.at !== i) {
                this.at = i;
                cx.notify();
              }
            })
            .on_click((_e, cx) => {
              this.at = i;
              item.action();
              cx.notify();
            })
            .when(Boolean(item.icon), (el) => el.child(icon(item.icon, 14).text_color(t.muted)))
            .child(div().flex_1().truncate().child(item.label))
            .when(deck, (el) =>
              el.child(
                div()
                  .flex_none()
                  .text_size(12)
                  .text_color(t.dim)
                  .child(String(i + 1)),
              ),
            )
            .when(item.checked, (el) => el.child(icon('check', 14)));
          if (item.separated) {
            return [v_flex().flex_none().child(div().mx(7).my(4).h(1).bg(t.border)).child(row)];
          }
          return [row];
        }),
      );
  }
}

function machinesFromSpaces() {
  const result = new Map([[null, null]]);
  for (const space of spaces()) {
    const name = space.machine ?? null;
    if (!result.get(name) || space.active) {
      result.set(name, space);
    }
  }
  return result;
}
