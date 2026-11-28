import { execFile } from "node:child_process";
import type { Plugin } from "@opencode/plugin";
import {
  claudeCodeLogin,
  expireMeters,
  fetchAnthropicUsage,
  fetchGoUsage,
  parseAnthropicRateLimits,
  type Fetch,
  type Meter,
  type Quota,
} from "./quota.js";
import { ModelProfilesRpc } from "./rpc.js";

type Credential =
  | { type: "oauth"; access: string; expires?: number }
  | { type: "key"; key: string }
  | { type: "external" };

export interface QuotaDeps {
  /** The integration that authenticates a provider, if any. */
  integrationOf(providerID: string): Promise<string | undefined>;
  /** The active credential of an integration, if any. */
  credentialOf(integrationID: string): Promise<Credential | undefined>;
  /** Claude Code's stored credentials JSON (used by the claude-agent provider). */
  claudeCodeCredentials(): Promise<string | undefined>;
  /** The rate limits of the provider's latest response, if any was seen. */
  rateLimits(providerID: string): Meter[] | undefined;
  fetch: Fetch;
}

const errorQuota = (error: unknown): Quota => ({
  status: "error",
  message: error instanceof Error ? error.message : String(error),
});

/**
 * claude-agent runs through the Claude Agent SDK, which signs in with Claude
 * Code's own subscription login rather than an OpenCode integration. It needs
 * nothing from OpenCode, so the TUI calls this directly.
 */
export async function claudeAgentQuota(
  deps: Pick<QuotaDeps, "claudeCodeCredentials" | "fetch">,
): Promise<Quota> {
  try {
    const raw = await deps.claudeCodeCredentials();
    const login = raw ? claudeCodeLogin(raw) : undefined;
    if (!login) return { status: "error", message: "Claude Code is not signed in" };
    const meters = await fetchAnthropicUsage(login.token, deps.fetch, { fiveHour: !login.ultra });
    return { status: "ok", meters };
  } catch (error) {
    return errorQuota(error);
  }
}

/** Resolve the quota of one provider from the credential it authenticates with. */
export async function lookupQuota(providerID: string, deps: QuotaDeps): Promise<Quota> {
  try {
    if (providerID === "claude-agent") return await claudeAgentQuota(deps);

    const integrationID = await deps.integrationOf(providerID);
    if (!integrationID) return { status: "unsupported" };
    const credential = await deps.credentialOf(integrationID);
    if (!credential) return { status: "unsupported" };
    // An API key has no quota; Anthropic still reports per-minute rate limits
    // on every response, captured by the http.response hook below.
    // The Go endpoint takes the same key the provider authenticates with.
    if (integrationID === "opencode-go") {
      const token =
        credential.type === "key"
          ? credential.key
          : credential.type === "oauth"
            ? credential.access
            : undefined;
      if (!token) return { status: "unsupported" };
      return { status: "ok", meters: await fetchGoUsage(token, deps.fetch) };
    }
    if (credential.type !== "oauth") {
      if (integrationID !== "anthropic") return { status: "unsupported", hint: "API key" };
      const meters = deps.rateLimits(providerID);
      if (!meters?.length) return { status: "unsupported", hint: "no requests yet" };
      return { status: "ok", meters: expireMeters(meters, Date.now()) };
    }
    if (credential.expires !== undefined && credential.expires < Date.now()) {
      return { status: "error", message: `${integrationID} sign-in expired` };
    }

    if (integrationID === "anthropic") {
      return { status: "ok", meters: await fetchAnthropicUsage(credential.access, deps.fetch) };
    }
    return { status: "unsupported" };
  } catch (error) {
    return errorQuota(error);
  }
}

/** Claude Code stores its login in the macOS Keychain under this service. */
export const readClaudeCodeKeychain = (): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
      { timeout: 5_000 },
      (error, stdout) => resolve(error ? undefined : stdout.trim() || undefined),
    );
  });

export const serverPlugin: Plugin.Plugin = {
  id: "opencode.model-profiles",
  async setup(context) {
    const rateLimits = new Map<string, Meter[]>();
    const responses = await context.session.hook(
      "http.response",
      (input) => {
        const meters = parseAnthropicRateLimits(input.response.headers);
        if (meters.length > 0) rateLimits.set(input.model.providerID, meters);
      },
      { providerID: "anthropic" },
    );

    const deps: QuotaDeps = {
      integrationOf: async (providerID) => {
        try {
          return (await context.provider.get({ providerID })).data.integrationID;
        } catch {
          return undefined;
        }
      },
      credentialOf: async (integrationID) => {
        const connection = await context.integration.connection.active(integrationID);
        if (!connection) return undefined;
        return (await context.integration.connection.resolve(connection)) as Credential | undefined;
      },
      claudeCodeCredentials: readClaudeCodeKeychain,
      rateLimits: (providerID) => rateLimits.get(providerID),
      fetch: (url, init) => fetch(url, init),
    };

    const registration = await context.rpc.register(ModelProfilesRpc, {
      quota: async (input) => lookupQuota((input as { providerID: string }).providerID, deps),
    });
    return async () => {
      await registration.dispose();
      await responses.dispose();
    };
  },
};
