import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { JSX } from 'solid-js';

// OpenTUI's Bun plugin compiles the sidebar's JSX with Solid's reactive transform and swaps Solid's
// server build for the client one, as the host does. It only applies to modules loaded after it,
// so everything that touches Solid is imported dynamically.
const { ensureSolidTransformPlugin } = await import('@opentui/solid/bun-plugin');
ensureSolidTransformPlugin();
const { testRender } = await import('@opentui/solid');
const { createStore, produce } = await import('solid-js/store');
const { default: plugin } = await import('../src/tui.js');

const PROFILES = JSON.stringify({
  profiles: {
    go: { color: '#ff8800', model: 'opencode-go/mimo-v2.6' },
    plain: { model: 'openai/gpt-5.6-terra' },
  },
});

function makeFixture(profiles = PROFILES) {
  const dir = mkdtempSync(join(tmpdir(), 'model-profiles-sidebar-'));
  mkdirSync(join(dir, '.opencode'));
  writeFileSync(join(dir, '.opencode', 'model-profiles.jsonc'), profiles);
  writeFileSync(join(dir, '.opencode', 'opencode.jsonc'), '{}\n');
  return { dir, configPath: join(dir, '.opencode', 'opencode.jsonc') };
}

type Command = { run: (input?: string) => Promise<void> };

function makeHost(directory: string, active: Record<string, string> = {}) {
  const slots: Record<string, () => JSX.Element> = {};
  const commands: Command[] = [];
  const store = <T extends object>(initial: T) => {
    const [state, setState] = createStore(initial);
    return [state, (update: (draft: T) => void) => setState(produce(update))] as const;
  };
  const context = {
    location: { directory },
    theme: {
      text: {
        base: '#ffffff',
        muted: '#888888',
        faint: '#444444',
        feedback: {
          success: { base: '#00ff00' },
          warning: { base: '#ffff00' },
          error: { base: '#ff0000' },
        },
      },
    },
    storage: {
      // The stored state persists across restarts; seed it with the active profiles.
      store: <T extends object>(key: string, input: { initial: T }) =>
        store(key === 'state' ? ({ active, snapshots: {} } as T) : input.initial),
      memory: <T extends object>(_key: string, input: { initial: T }) => store(input.initial),
    },
    data: {
      on: () => () => {},
      location: { default: () => ({ directory }), provider: { list: () => [] } },
    },
    ui: {
      model: { current: () => undefined },
      router: { current: () => ({ type: 'home' }) },
      toast: { show: () => {} },
      slot: (input: { append: string; render: () => JSX.Element }) => {
        slots[input.append] = input.render;
        return () => {};
      },
    },
    keymap: {
      layer: (factory: () => { commands: Command[] }) => void commands.push(...factory().commands),
    },
  };
  const cleanup = plugin.setup!(context as never) as () => void;
  cleanups.push(cleanup);
  slots.app!();

  return {
    run: (input: string) => commands[0]!.run(input),
    mount: async () => {
      const setup = await testRender(() => slots['sidebar.content']!(), { width: 40, height: 6 });
      mounted.push(setup);
      await setup.renderOnce();
      return setup;
    },
  };
}

const mounted: Array<{ renderer: { destroy(): void } }> = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const setup of mounted.splice(0)) {
    setup.renderer.destroy();
  }
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

async function header(setup: Awaited<ReturnType<ReturnType<typeof makeHost>['mount']>>) {
  await setup.renderOnce();
  const spans = setup.captureSpans().lines[0]!.spans.filter((span) => span.text.trim() !== '');
  const name = spans.at(-1)!;
  return {
    text: setup.captureCharFrame().split('\n')[0]!.trimEnd(),
    color: name.fg.toInts().slice(0, 3),
  };
}

describe('sidebar profile header', () => {
  test('shows the active profile in its color', async () => {
    const fixture = makeFixture();
    const host = makeHost(fixture.dir, { [fixture.configPath]: 'go' });
    const setup = await host.mount();
    expect(await header(setup)).toEqual({ text: '▼ Profile: go', color: [255, 136, 0] });
  });

  test('follows a switch; default and uncolored profiles use the base color', async () => {
    const fixture = makeFixture();
    const host = makeHost(fixture.dir);
    const setup = await host.mount();
    expect(await header(setup)).toEqual({ text: '▼ Profile: default', color: [255, 255, 255] });

    await host.run('go');
    expect(await header(setup)).toEqual({ text: '▼ Profile: go', color: [255, 136, 0] });

    await host.run('plain');
    expect(await header(setup)).toEqual({ text: '▼ Profile: plain', color: [255, 255, 255] });
  });

  test('picks up a changed profiles file', async () => {
    const fixture = makeFixture();
    const host = makeHost(fixture.dir, { [fixture.configPath]: 'go' });
    const setup = await host.mount();
    expect((await header(setup)).color).toEqual([255, 136, 0]);

    const recolored = JSON.stringify({ profiles: { go: { color: '#0000ff' }, plain: {} } });
    const path = join(fixture.dir, '.opencode', 'model-profiles.jsonc');
    writeFileSync(path, recolored);
    // Make sure the modification time moves even on a coarse clock.
    utimesSync(path, new Date(), new Date(Date.now() + 5_000));
    await host.run('plain');
    await host.run('go');
    expect((await header(setup)).color).toEqual([0, 0, 255]);
  });

  test('an invalid profiles file falls back to an uncolored default', async () => {
    const fixture = makeFixture(JSON.stringify({ profiles: { go: { color: 'red' } } }));
    const host = makeHost(fixture.dir, { [fixture.configPath]: 'go' });
    const setup = await host.mount();
    expect(await header(setup)).toEqual({ text: '▼ Profile: default', color: [255, 255, 255] });
  });
});
