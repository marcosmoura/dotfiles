import { afterEach, describe, expect, test } from 'bun:test';

import { BoxRenderable, TextRenderable } from '@opentui/core';
import { createTestRenderer, type TestRendererSetup } from '@opentui/core/testing';

import { registerTimestamps } from '../src/timestamps-view.js';
import { formatStamp } from '../src/timestamps.js';

const CREATED = new Date(2026, 11, 12, 10).getTime();

const mounted: TestRendererSetup[] = [];
afterEach(() => {
  for (const setup of mounted.splice(0)) {
    setup.renderer.destroy();
  }
});

async function host(options: { route?: unknown; list?: () => unknown[] } = {}) {
  const setup = await createTestRenderer({ width: 40, height: 6 });
  mounted.push(setup);
  const ctx = setup.renderer;
  const row = new BoxRenderable(ctx, { id: 'u1' });
  row.add(new TextRenderable(ctx, { content: 'hello' }));
  ctx.root.add(row);

  const frames = new Set<() => Promise<void>>();
  const toasts: string[] = [];
  let renders = 0;
  // The real renderer, with its frame callbacks and draw requests taken over by the test.
  const overrides: Record<PropertyKey, unknown> = {
    setFrameCallback: (callback: () => Promise<void>) => void frames.add(callback),
    removeFrameCallback: (callback: () => Promise<void>) => void frames.delete(callback),
    requestRender: () => void (renders += 1),
  };
  const renderer = new Proxy(ctx, {
    get: (target, key) => {
      if (key in overrides) {
        return overrides[key];
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const context = {
    renderer,
    theme: { text: { muted: '#888888' } },
    ui: {
      router: { current: () => options.route ?? { type: 'session', sessionID: 's1' } },
      toast: { show: (input: { message: string }) => void toasts.push(input.message) },
    },
    data: {
      session: {
        message: {
          list: options.list ?? (() => [{ id: 'u1', type: 'user', time: { created: CREATED } }]),
        },
      },
    },
  };
  const cleanup = registerTimestamps(context as never);
  const frame = async () => {
    for (const callback of frames) {
      await callback();
    }
  };
  const screen = async () => {
    await setup.renderOnce();
    return setup.captureCharFrame().split('\n')[0]!.trimEnd();
  };
  return { cleanup, frames, frame, screen, toasts, renders: () => renders };
}

describe('registerTimestamps', () => {
  test('stamps the open session after a frame, asks to draw again, and takes it all away on cleanup', async () => {
    const h = await host();
    expect(h.frames.size).toBe(1);
    const before = h.renders();
    await h.frame();
    // OpenTUI asks too while it builds the new line, so count only that a draw was asked for.
    expect(h.renders()).toBeGreaterThan(before);
    expect(await h.screen()).toBe(formatStamp(CREATED, Date.now()));
    // Nothing changed: no extra draw.
    const after = h.renders();
    await h.frame();
    expect(h.renders()).toBe(after);
    h.cleanup();
    expect(h.frames.size).toBe(0);
    // The times go with the plugin.
    expect(await h.screen()).toBe('hello');
  });

  test('does nothing outside a session', async () => {
    let asked = false;
    const h = await host({ route: { type: 'home' }, list: () => ((asked = true), []) });
    await h.frame();
    expect(asked).toBe(false);
    expect(await h.screen()).toBe('hello');
  });

  test('a failure turns the times off with one warning instead of failing every frame', async () => {
    let calls = 0;
    const h = await host({
      list: () => {
        calls += 1;
        throw new Error('changed');
      },
    });
    await h.frame();
    await h.frame();
    expect(calls).toBe(1);
    expect(h.toasts).toEqual(['Message times are off: changed']);
  });
});
