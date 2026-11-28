import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { cacheDir, CLI, command, memoryDir, quote, settings, slug } from "./config";
import { useSandbox } from "./testing";

const box = useSandbox();

describe("settings", () => {
  test("defaults", () => {
    expect(settings()).toEqual({ minHours: 24, minSessions: 3, model: "opus", effort: "high" });
  });

  test("reads the environment on every call and ignores values that are not numbers", () => {
    process.env.DREAM_MIN_HOURS = "1.5";
    process.env.DREAM_MIN_SESSIONS = "7";
    process.env.DREAM_CLAUDE_MODEL = "sonnet";
    process.env.DREAM_CLAUDE_EFFORT = "low";
    expect(settings()).toEqual({ minHours: 1.5, minSessions: 7, model: "sonnet", effort: "low" });
    process.env.DREAM_MIN_HOURS = "soon";
    expect(settings().minHours).toBe(24);
  });
});

describe("paths", () => {
  test("slug replaces every character but letters and digits with a dash", () => {
    expect(slug("/Users/me/my proj.v2_x")).toBe("-Users-me-my-proj-v2-x");
  });

  test("the memory folder sits next to the project transcripts", () => {
    expect(memoryDir(box.cwd)).toBe(join(box.projectDir(), "memory"));
    expect(memoryDir(box.cwd, "/x/y/abc.jsonl")).toBe("/x/y/memory");
  });

  test("DREAM_MEMORY_DIR overrides it and expands the tilde", () => {
    process.env.DREAM_MEMORY_DIR = "~/custom/mem";
    expect(memoryDir(box.cwd, "/t/x.jsonl")).toBe(join(box.home, "custom", "mem"));
    process.env.DREAM_MEMORY_DIR = "~";
    expect(memoryDir(box.cwd)).toBe(box.home);
  });

  test("the cache is a stable twelve-character hash under ~/.cache/dream", () => {
    const cache = cacheDir("/some/memory");

    expect(cache).toMatch(new RegExp(`^${join(box.home, ".cache", "dream")}/[0-9a-f]{12}$`));
    expect(cacheDir("/some/memory")).toBe(cache);
    expect(cacheDir("/other/memory")).not.toBe(cache);
  });
});

describe("command", () => {
  test("quotes only the words that need it", () => {
    expect(quote("/a/b.md")).toBe("/a/b.md");
    expect(quote("it's here")).toBe(`'it'"'"'s here'`);
    expect(command("finish", "/my memory")).toBe(
      `${quote(process.execPath)} ${CLI} finish '/my memory'`,
    );
  });
});
