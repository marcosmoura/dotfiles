import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { start } from "./cli";
import { cacheDir, command, memoryDir } from "./config";
import { hookEnd, hookStart, launchRun, parseHookInput, type Launch } from "./hooks";
import { isPending } from "./memory";
import { gitIn, pendingRepo, useSandbox } from "./testing";

const box = useSandbox();

describe("parseHookInput", () => {
  test("reads cwd and transcript_path and tolerates empty or bad input", () => {
    expect(parseHookInput('{"cwd":"/x","transcript_path":"/t.jsonl"}')).toEqual({
      cwd: "/x",
      transcript: "/t.jsonl",
    });
    expect(parseHookInput('{"cwd":"/x","transcript_path":""}')).toEqual({
      cwd: "/x",
      transcript: undefined,
    });
    expect(parseHookInput("").cwd).toBe(process.cwd());
    expect(parseHookInput("nope").cwd).toBe(process.cwd());
  });
});

describe("hookEnd", () => {
  const calls: Parameters<Launch>[] = [];
  const launch: Launch = (...args) => calls.push(args);

  function withMemory(lastSeconds?: number): string {
    const memory = memoryDir(box.cwd);

    calls.length = 0;
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, "MEMORY.md"), "# idx\n");

    if (lastSeconds !== undefined) {
      gitIn(memory, "init", "-q");
      mkdirSync(join(memory, ".git", "dream"));
      writeFileSync(join(memory, ".git", "dream", "last"), String(lastSeconds));
    }

    return memory;
  }

  const hoursAgo = (hours: number): number => Date.now() / 1000 - hours * 3600;

  test("does nothing inside a dream", () => {
    withMemory();
    process.env.DREAM_RUNNING = "1";
    expect(hookEnd({ cwd: box.cwd }, launch)).toBe(false);
  });

  test("does nothing without a memory index", () => {
    expect(hookEnd({ cwd: box.cwd }, launch)).toBe(false);
  });

  test("does nothing while a dream is pending", () => {
    pendingRepo(memoryDir(box.cwd));
    expect(hookEnd({ cwd: box.cwd }, launch)).toBe(false);
  });

  test("does nothing before DREAM_MIN_HOURS since the last dream", () => {
    withMemory(hoursAgo(23));
    expect(hookEnd({ cwd: box.cwd }, launch)).toBe(false);
    process.env.DREAM_MIN_HOURS = "1";
    expect(hookEnd({ cwd: box.cwd }, launch)).toBe(true);
  });

  test("starts a background run, logging to the cache", () => {
    const memory = withMemory(hoursAgo(25));

    expect(hookEnd({ cwd: box.cwd }, launch)).toBe(true);
    expect(calls).toEqual([[["run", box.cwd], join(cacheDir(memory), "dream.log")]]);
  });

  test("a memory that never dreamed is due, and the transcript is passed on", () => {
    const transcript = join(box.projectDir(), "abc.jsonl");

    withMemory();
    hookEnd({ cwd: box.cwd, transcript }, launch);
    expect(calls[0]?.[0]).toEqual(["run", box.cwd, transcript]);
  });
});

describe("launchRun", () => {
  test("starts the run in its own session, marked as a dream, appending to the log", async () => {
    const log = join(box.root, "logs", "dream.log");
    const script = 'echo "$0 $DREAM_RUNNING $$ $(ps -o pgid= -p $$ | tr -d " ")"';

    mkdirSync(join(box.root, "logs"));
    writeFileSync(log, "earlier\n");
    launchRun(["run"], log, ["/bin/sh", "-c", script]);

    const deadline = Date.now() + 10_000;

    while (readFileSync(log, "utf8").split("\n").length < 3 && Date.now() < deadline) {
      await Bun.sleep(20);
    }

    const [earlier, line] = readFileSync(log, "utf8").split("\n");
    const [arg, running, pid, group] = line!.split(" ");

    expect(earlier).toBe("earlier");
    expect([arg, running]).toEqual(["run", "1"]);
    // A process group of its own: it leads it, and it is not the test's.
    expect(group).toBe(pid);
    expect(group).not.toBe(String(process.pid));
  });
});

describe("hookStart", () => {
  test("says nothing without a pending dream, and creates nothing", () => {
    expect(hookStart({ cwd: box.cwd })).toBe("");
  });

  test("says nothing inside a dream", () => {
    pendingRepo(memoryDir(box.cwd));
    process.env.DREAM_RUNNING = "1";
    expect(hookStart({ cwd: box.cwd })).toBe("");
  });

  test("asks for review of a pending dream with its status and the apply command", () => {
    const memory = pendingRepo(memoryDir(box.cwd));
    const out = hookStart({ cwd: box.cwd });

    expect(out).toStartWith("DREAM PENDING REVIEW.");
    expect(out).toContain(`${command("apply", memory)} all|none|FILE...`);
    expect(out).toContain("Changed files:");
  });

  test("announces a dream in progress without offering it for review", () => {
    start(box.cwd);

    const out = hookStart({ cwd: box.cwd });

    expect(out).toContain("in progress");
    expect(out).not.toContain("DREAM PENDING REVIEW");
    expect(isPending(memoryDir(box.cwd))).toBe(true);
  });
});
