import { describe, expect, test } from 'bun:test';

// OpenTUI's Bun plugin compiles the plugin's JSX with Solid's reactive transform and swaps Solid's
// server build for the client one, as the host does. It only applies to modules loaded after it,
// so everything that touches Solid is imported dynamically.
const { ensureSolidTransformPlugin } = await import('@opentui/solid/bun-plugin');
ensureSolidTransformPlugin();
const { createStore, produce } = await import('solid-js/store');
const { default: plugin } = await import('../tui.js');
const { default: server } = await import('../index.js');

describe('plugin', () => {
  test('adds the Prompts section, which follows the transcript, and removes both', () => {
    const slots: string[] = [];
    const frames = new Set<unknown>();
    let unregistered = 0;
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
        slot: (input: { append: string }) => {
          slots.push(input.append);
          return () => void (unregistered += 1);
        },
      },
    };

    expect(plugin.id).toBe('dotfiles.extras.prompt-rail');
    expect(server.id).toBe('dotfiles.extras.prompt-rail');
    const cleanup = plugin.setup!(context as never) as () => void;
    expect(slots).toEqual(['sidebar.content']);
    expect(frames.size).toBe(1);
    cleanup();
    expect(unregistered).toBe(1);
    expect(frames.size).toBe(0);
  });
});
