import type { Plugin } from '@opencode/plugin/tui';
import type { Renderable } from '@opentui/core';

import { stampTranscript, unstampTranscript, type StampMessage } from './timestamps.js';

/**
 * Keeps the times on the open session's transcript. It looks after every drawn frame, since the
 * host mounts and remounts rows as the transcript scrolls and streams. A frame walks the whole
 * render tree once, then looks only at the rows of the session's messages; the host mounts only
 * the rows near the viewport, which keeps that small.
 */
export function registerTimestamps(context: Plugin.Context): () => void {
  let failed = false;
  const onFrame = async () => {
    if (failed) {
      return;
    }
    try {
      const route = context.ui.router.current();
      if (route.type !== 'session') {
        return;
      }
      const messages = context.data.session.message.list(route.sessionID) as StampMessage[];
      const changed = stampTranscript(context.renderer.root as unknown as Renderable, messages, {
        ctx: context.renderer as never,
        now: Date.now(),
        fg: context.theme.text.muted,
      });
      if (changed) {
        context.renderer.requestRender();
      }
    } catch (error) {
      // The render tree is not public API: when a host update changes it, stop instead of
      // failing on every frame.
      failed = true;
      context.ui.toast.show({
        message: `Message times are off: ${error instanceof Error ? error.message : String(error)}`,
        variant: 'warning',
      });
    }
  };
  context.renderer.setFrameCallback(onFrame);
  context.renderer.requestRender();
  return () => {
    context.renderer.removeFrameCallback(onFrame);
    // Unloaded: take the times away instead of leaving them until the host remounts their rows.
    try {
      if (unstampTranscript(context.renderer.root as unknown as Renderable)) {
        context.renderer.requestRender();
      }
    } catch {
      // The renderer is already gone.
    }
  };
}
