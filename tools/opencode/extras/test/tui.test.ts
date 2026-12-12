import { describe, expect, test } from 'bun:test';

// OpenTUI's Bun plugin compiles the plugin's JSX with Solid's reactive transform and swaps Solid's
// server build for the client one, as the host does. It only applies to modules loaded after it,
// so everything that touches Solid is imported dynamically.
const { ensureSolidTransformPlugin } = await import('@opentui/solid/bun-plugin');
ensureSolidTransformPlugin();
const { createStore, produce } = await import('solid-js/store');
const { default: plugin } = await import('../src/tui.js');

describe('terminal plugin', () => {
  test('adds the Provider and Subagents sections and the message times, and removes them all', () => {
    const slots: string[] = [];
    let unregistered = 0;
    const frames = new Set<unknown>();
    const store = <T extends object>(_key: string, input: { initial: T }) => {
      const [state, setState] = createStore(input.initial);
      return [state, (update: (draft: T) => void) => setState(produce(update))] as const;
    };
    const context = {
      storage: { store, memory: store },
      data: { on: () => () => {} },
      renderer: {
        setFrameCallback: (callback: unknown) => void frames.add(callback),
        removeFrameCallback: (callback: unknown) => void frames.delete(callback),
        requestRender: () => {},
      },
      ui: {
        slot: (input: { append: string; render: () => unknown }) => {
          // The Provider section draws its header; the Subagents one takes a session.
          slots.push(input.render.length === 0 ? 'provider' : 'subagents');
          expect(input.append).toBe('sidebar.content');
          return () => void (unregistered += 1);
        },
      },
    };

    expect(plugin.id).toBe('dotfiles.extras.tui');
    const cleanup = plugin.setup!(context as never) as () => void;
    expect(slots).toEqual(['provider', 'subagents']);
    expect(frames.size).toBe(1);
    cleanup();
    expect(unregistered).toBe(2);
    expect(frames.size).toBe(0);
  });
});
