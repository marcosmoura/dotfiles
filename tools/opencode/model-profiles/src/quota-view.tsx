import type { Plugin } from '@opencode/plugin/tui';
import { createEffect, Index, Show } from 'solid-js';

import {
  antigravityPool,
  formatMeter,
  formatSpend,
  isAntigravityModel,
  nextReset,
  openCodeQuota,
  severity,
  type Meter,
  type OpenCodeLimits,
  type Quota,
} from './quota.js';
import { ModelProfilesRpc } from './rpc.js';
import {
  anthropicMonthSpend,
  antigravityPoolQuota,
  cachedClaudeAgentQuota,
  claudeUsageCacheDeps,
} from './server.js';

interface Entry {
  quota: Quota;
  fetchedAt: number;
}

/** Re-fetch a provider's quota once it is older than this. */
const TTL = 60_000;
/** Minimum gap between fetches, even when a finished turn asks for one. */
const MIN_GAP = 15_000;

/**
 * Sidebar line with the quota of the provider behind the prompt's selected
 * model. The prompt follows the selected agent, so switching from `build` to
 * `plan` shows the provider of `plan`'s model.
 */
export function registerQuotaSidebar(
  context: Plugin.Context,
  profile: () => { name: string; color?: string },
  monthSpend: () => Promise<number | undefined> = anthropicMonthSpend,
  antigravityFallback: (modelID: string) => Promise<Quota> = antigravityPoolQuota,
): () => void {
  // In-memory cache: survives hot reloads, shared by every render.
  const [cache, updateCache] = context.storage.memory('quota', {
    initial: { entries: {} as Record<string, Entry> },
  });
  const inflight = new Set<string>();
  // A (re)load retries failed lookups right away instead of after the TTL.
  updateCache((draft) => {
    for (const [providerID, entry] of Object.entries(draft.entries)) {
      if (entry.quota.status !== 'ok') {
        delete draft.entries[providerID];
      }
    }
  });

  const location = () => context.location ?? context.data.location.default();
  const currentProvider = (): string | undefined => context.ui.model.current()?.providerID;
  const currentModel = (): string | undefined => context.ui.model.current()?.modelID;

  // Antigravity models share a cache entry per quota pool (`gemini` vs `3p`),
  // separate from native Google.
  const cacheKey = (providerID: string, modelID?: string): string =>
    providerID === 'google' && modelID !== undefined && isAntigravityModel(modelID)
      ? `google/antigravity/${antigravityPool(modelID)}`
      : providerID;

  const load = async (providerID: string, modelID?: string): Promise<Quota> => {
    if (providerID === 'claude-agent') {
      return cachedClaudeAgentQuota(claudeUsageCacheDeps);
    }
    // Zen budgets come from the Console workspace. Go goes through the server
    // half, which reads Go usage with the provider's own API key.
    if (providerID === 'opencode') {
      const result = await context.client.experimental.usage.limits({
        location: { directory: location().directory },
      });
      return openCodeQuota(providerID, result.data as OpenCodeLimits | null);
    }
    if (providerID === 'anthropic') {
      return withSpend(await serverQuota(providerID));
    }
    if (providerID === 'google' && modelID !== undefined && isAntigravityModel(modelID)) {
      const quota = await serverQuota(providerID, modelID);
      if (quota.status !== 'unsupported' || quota.hint === 'restart service') {
        return quota;
      }
      // An older server half returns `unsupported` when `google` has no native
      // OpenCode connection; read opencode-antigravity-auth's pool from the TUI.
      return antigravityFallback(modelID);
    }
    return serverQuota(providerID, modelID);
  };

  // An API key has no balance endpoint; with an Admin API key the sidebar adds
  // this month's spend next to the rate limits the server half reports.
  const withSpend = async (quota: Quota): Promise<Quota> => {
    let dollars: number | undefined;
    try {
      dollars = await monthSpend();
    } catch (error) {
      return quota.status === 'ok'
        ? quota
        : { status: 'error', message: error instanceof Error ? error.message : String(error) };
    }
    if (dollars === undefined) {
      return quota;
    }
    return { status: 'ok', meters: quota.status === 'ok' ? quota.meters : [], monthSpend: dollars };
  };

  const serverQuota = async (providerID: string, modelID?: string): Promise<Quota> => {
    // Only Antigravity needs the model; every other lookup keeps the original
    // input, so a server half that predates modelID still answers them.
    const input =
      providerID === 'google' && modelID !== undefined && isAntigravityModel(modelID)
        ? { providerID, modelID }
        : { providerID };
    try {
      return (await context.client.rpc(ModelProfilesRpc).quota(input)) as Quota;
    } catch (error) {
      // The background service loads a plugin's server half once per process
      // and does not pick up changes until `opencode service restart`.
      if (String((error as { type?: unknown })?.type ?? error).includes('rpc.unavailable')) {
        return { status: 'unsupported', hint: 'restart service' };
      }
      throw error;
    }
  };

  const refresh = async (providerID: string, modelID?: string, force = false): Promise<void> => {
    const key = cacheKey(providerID, modelID);
    const entry = cache.entries[key];
    const age = entry ? Date.now() - entry.fetchedAt : Number.POSITIVE_INFINITY;
    if (inflight.has(key) || age < (force ? MIN_GAP : TTL)) {
      return;
    }
    inflight.add(key);
    let quota: Quota;
    try {
      quota = await load(providerID, modelID);
    } catch (error) {
      quota = { status: 'error', message: error instanceof Error ? error.message : String(error) };
    } finally {
      inflight.delete(key);
    }
    updateCache((draft) => {
      draft.entries[key] = { quota, fetchedAt: Date.now() };
    });
  };

  const refreshCurrent = (force = false) => {
    const providerID = currentProvider();
    if (providerID) {
      void refresh(providerID, currentModel(), force);
    }
  };

  // A finished turn is when usage moves; the timer keeps idle windows current.
  const stopIdle = context.data.on('session.idle', () => refreshCurrent(true));
  const timer = setInterval(() => refreshCurrent(), TTL);

  const providerName = (providerID: string): string =>
    context.data.location.provider.list(location())?.find((p) => p.id === providerID)?.name ??
    providerID;

  // Open/closed survives restarts, like the host's own sidebar sections.
  const [view, updateView] = context.storage.store('quota-view', { initial: { open: true } });

  const unregister = context.ui.slot({
    append: 'sidebar.content',
    render: () => {
      createEffect(() => {
        const providerID = currentProvider();
        const modelID = currentModel();
        if (providerID) {
          void refresh(providerID, modelID);
        }
      });

      const theme = context.theme;
      const tones = {
        normal: theme.text.feedback.success.base,
        warning: theme.text.feedback.warning.base,
        error: theme.text.feedback.error.base,
      };
      const quota = () => {
        const providerID = currentProvider();
        return providerID ? cache.entries[cacheKey(providerID, currentModel())]?.quota : undefined;
      };
      const meters = (): Meter[] => {
        const value = quota();
        return value?.status === 'ok' ? value.meters : [];
      };
      const status = (): string => {
        const value = quota();
        if (!currentProvider()) {
          return 'no model selected';
        }
        if (!value) {
          return '…';
        }
        if (value.status === 'error') {
          return 'unavailable';
        }
        if (value.status === 'unsupported') {
          return value.hint ?? 'n/a';
        }
        return 'n/a';
      };
      // The leading dot takes the color of the most constrained meter.
      const worst = () => {
        const levels = meters().map(severity);
        if (levels.includes('error')) {
          return tones.error;
        }
        if (levels.includes('warning')) {
          return tones.warning;
        }
        return tones.normal;
      };
      const provider = () => {
        const providerID = currentProvider();
        return providerID ? providerName(providerID) : 'none';
      };
      const spend = (): number | undefined => {
        const value = quota();
        return value?.status === 'ok' ? value.monthSpend : undefined;
      };
      const reset = () => nextReset(meters(), Date.now());
      const dot = () => <span style={{ fg: theme.text.faint }}>{' · '}</span>;
      const toggle = () => void updateView((draft) => void (draft.open = !draft.open));

      return (
        <box flexDirection="column">
          {/* Drawn like the host's own sidebar headers (Todo, MCP). */}
          <box flexDirection="row" gap={1} onMouseDown={toggle}>
            <text fg={theme.text.base}>{view.open ? '▼' : '▶'}</text>
            <text fg={theme.text.base} wrapMode="none" truncate>
              <b>
                Profile:{' '}
                <span style={{ fg: profile().color ?? theme.text.base }}>{profile().name}</span>
              </b>
            </text>
          </box>
          <Show when={view.open}>
            <text fg={theme.text.base} wrapMode="none" truncate>
              Model Provider: {provider()}
            </text>
          </Show>
          <Show
            when={meters().length > 0}
            fallback={
              <Show when={spend() === undefined}>
                <text fg={theme.text.muted}>{status()}</text>
              </Show>
            }
          >
            <text wrapMode="none">
              <span style={{ fg: worst() }}>{'● '}</span>
              <Index each={meters()}>
                {(item, index) => (
                  <>
                    <Show when={index > 0}>{dot()}</Show>
                    <span style={{ fg: tones[severity(item())] }}>{formatMeter(item())}</span>
                  </>
                )}
              </Index>
            </text>
            <Show when={reset()}>
              <text fg={theme.text.muted} wrapMode="none" truncate>
                {`resets in ${reset()}`}
              </text>
            </Show>
          </Show>
          <Show when={spend() !== undefined}>
            <text fg={theme.text.base} wrapMode="none" truncate>
              {`${formatSpend(spend() ?? 0)} spent this month`}
            </text>
          </Show>
        </box>
      );
    },
  });

  return () => {
    clearInterval(timer);
    stopIdle();
    unregister();
  };
}
