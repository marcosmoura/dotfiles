import { describe, expect, test } from "bun:test";
import { lookupQuota, type QuotaDeps } from "../src/server.js";

const USAGE = { five_hour: { utilization: 20 }, seven_day: { utilization: 50 } };

function deps(overrides: Partial<QuotaDeps> = {}) {
  const urls: string[] = [];
  const value: QuotaDeps = {
    integrationOf: async (providerID) => providerID,
    credentialOf: async () => ({ type: "oauth", access: "tok" }),
    claudeCodeCredentials: async () =>
      JSON.stringify({ claudeAiOauth: { accessToken: "cc", subscriptionType: "max" } }),
    rateLimits: () => undefined,
    fetch: async (url) => {
      urls.push(url);
      return new Response(JSON.stringify(USAGE));
    },
    ...overrides,
  };
  return { value, urls };
}

describe("lookupQuota", () => {
  test("claude-agent uses Claude Code's login", async () => {
    const { value, urls } = deps();
    expect(await lookupQuota("claude-agent", value)).toEqual({
      status: "ok",
      meters: [
        { label: "5h", percent: 20 },
        { label: "7d", percent: 50 },
      ],
    });
    expect(urls).toEqual(["https://api.anthropic.com/api/oauth/usage"]);
  });

  test("claude-agent on Ultra has no five-hour meter", async () => {
    const { value } = deps({
      claudeCodeCredentials: async () =>
        JSON.stringify({ claudeAiOauth: { accessToken: "cc", subscriptionType: "ultra" } }),
    });
    expect(await lookupQuota("claude-agent", value)).toEqual({
      status: "ok",
      meters: [{ label: "7d", percent: 50 }],
    });
  });

  test("claude-agent without a Claude Code login is an error", async () => {
    const { value } = deps({ claudeCodeCredentials: async () => undefined });
    expect(await lookupQuota("claude-agent", value)).toEqual({
      status: "error",
      message: "Claude Code is not signed in",
    });
  });

  test("opencode-go reads Go usage with its API key", async () => {
    const seen: string[] = [];
    const { value } = deps({
      credentialOf: async () => ({ type: "key", key: "go-key" }),
      fetch: async (url, init) => {
        seen.push(`${url} ${new Headers(init?.headers).get("authorization")}`);
        return new Response(
          JSON.stringify({ usage: { weekly: { status: "rate-limited", percent: 100 } } }),
        );
      },
    });
    expect(await lookupQuota("opencode-go", value)).toEqual({
      status: "ok",
      meters: [{ label: "wk", percent: 100, limited: true }],
    });
    expect(seen).toEqual(["https://opencode.ai/zen/go/v1/usage Bearer go-key"]);
  });

  test("an Anthropic OAuth credential reads subscription usage", async () => {
    const { value, urls } = deps();
    expect((await lookupQuota("anthropic", value)).status).toBe("ok");
    expect(urls).toEqual(["https://api.anthropic.com/api/oauth/usage"]);
  });

  test("an expired Anthropic sign-in is an error, without a request", async () => {
    const { value, urls } = deps({
      credentialOf: async () => ({ type: "oauth", access: "tok", expires: Date.now() - 1 }),
    });
    expect(await lookupQuota("anthropic", value)).toEqual({
      status: "error",
      message: "anthropic sign-in expired",
    });
    expect(urls).toEqual([]);
  });

  test("an Anthropic API key reports the latest rate limits, expiring passed windows", async () => {
    const future = Date.now() + 60_000;
    const { value, urls } = deps({
      credentialOf: async () => ({ type: "key", key: "k" }),
      rateLimits: (providerID) =>
        providerID === "anthropic"
          ? [
              { label: "req", percent: 10, resetsAt: future },
              { label: "in", percent: 90, resetsAt: Date.now() - 1, limited: true },
            ]
          : undefined,
    });
    expect(await lookupQuota("anthropic", value)).toEqual({
      status: "ok",
      meters: [
        { label: "req", percent: 10, resetsAt: future },
        { label: "in", percent: 0 },
      ],
    });
    expect(urls).toEqual([]);
  });

  test("an API key without data says why", async () => {
    const { value } = deps({ credentialOf: async () => ({ type: "key", key: "k" }) });
    expect(await lookupQuota("anthropic", value)).toEqual({
      status: "unsupported",
      hint: "no requests yet",
    });
    expect(await lookupQuota("openai", value)).toEqual({ status: "unsupported", hint: "API key" });
  });

  test("missing credentials and other integrations are unsupported", async () => {
    const none = deps({ credentialOf: async () => undefined });
    expect(await lookupQuota("anthropic", none.value)).toEqual({ status: "unsupported" });

    const noIntegration = deps({ integrationOf: async () => undefined });
    expect(await lookupQuota("custom", noIntegration.value)).toEqual({ status: "unsupported" });

    const openai = deps();
    expect(await lookupQuota("openai", openai.value)).toEqual({ status: "unsupported" });
    expect(openai.urls).toEqual([]);
  });

  test("a failed request becomes an error quota instead of throwing", async () => {
    const { value } = deps({ fetch: async () => new Response("", { status: 500 }) });
    expect(await lookupQuota("claude-agent", value)).toEqual({
      status: "error",
      message: "Anthropic usage: HTTP 500",
    });
  });
});
