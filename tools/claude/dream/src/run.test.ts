import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { BRANCH, CLI, LOCK_MS, MARK, memoryDir, SKILL } from "./config";
import { isAlive, isRunning, lockDir, lockOwner, releaseLock, takeLock } from "./lock";
import { claudeAgent, prompt, run, type RunOptions } from "./run";
import { deadPid, gitIn, setMtime, useSandbox } from "./testing";

const box = useSandbox();

const workspace = { memory: "/m", work: "/c/work", digests: "/c/sessions" };

async function runDream(options: RunOptions = {}): Promise<string> {
  const lines: string[] = [];

  await run(box.cwd, undefined, { log: (line) => lines.push(line), ...options });

  return lines.join("\n");
}

function addSessions(count: number): void {
  for (let i = 0; i < count; i += 1) {
    box.addSession(`s${i}`, `work ${i}`);
  }
}

describe("lock", () => {
  test("an interactive lock is abandoned after LOCK_MS", () => {
    const memory = memoryDir(box.cwd);

    expect(takeLock(memory)).toBe(true);
    expect(isRunning(memory)).toBe(true);
    setMtime(lockDir(memory), Date.now() - LOCK_MS - 60_000);
    expect(isRunning(memory)).toBe(false);
    expect(existsSync(lockDir(memory))).toBe(false);
  });

  test("a run lock older than LOCK_MS is stale even when its pid was reused", () => {
    const memory = memoryDir(box.cwd);

    expect(takeLock(memory, process.pid)).toBe(true);
    setMtime(lockDir(memory), Date.now() - LOCK_MS - 60_000);
    expect(isRunning(memory)).toBe(false);
    expect(existsSync(lockDir(memory))).toBe(false);
  });

  test("a killed run's lock is free", () => {
    const memory = memoryDir(box.cwd);

    expect(takeLock(memory, deadPid())).toBe(true);
    expect(takeLock(memory, process.pid)).toBe(true);
    expect(lockOwner(memory)).toBe(process.pid);
  });

  test("release leaves another holder's lock", () => {
    const memory = memoryDir(box.cwd);

    expect(takeLock(memory, process.pid)).toBe(true);
    releaseLock(memory);
    releaseLock(memory, process.pid + 1);
    expect(lockOwner(memory)).toBe(process.pid);
    releaseLock(memory, process.pid);
    expect(existsSync(lockDir(memory))).toBe(false);
  });
});

describe("the headless agent", () => {
  test("its prompt is marked and names the paths", () => {
    const text = prompt(workspace);

    expect(text).toStartWith(`${MARK} `);

    for (const part of [SKILL, "edit: /c/work", "read: /c/sessions", "/c/work/DREAM_REPORT.md"]) {
      expect(text).toContain(part);
    }
  });

  test("is claude, limited to editing the worktree, with the model overrides", () => {
    const argv = claudeAgent(workspace);
    const after = (flag: string): string | undefined => argv[argv.indexOf(flag) + 1];

    expect(argv.slice(0, 2)).toEqual(["claude", "-p"]);
    expect(after("--model")).toBe("opus");
    expect(after("--effort")).toBe("high");
    expect(argv).toContain("Edit(//c/work/**)");
    expect(argv).not.toContain("Bash");
    process.env.DREAM_CLAUDE_MODEL = "sonnet";
    process.env.DREAM_CLAUDE_EFFORT = "low";

    const changed = claudeAgent(workspace);

    expect(changed[changed.indexOf("--model") + 1]).toBe("sonnet");
    expect(changed[changed.indexOf("--effort") + 1]).toBe("low");
  });
});

describe("run", () => {
  test("skips below the minimum session count without touching git", async () => {
    addSessions(2);
    expect(await runDream()).toBe("dream: skip, 2 sessions < 3.");
    expect(existsSync(join(memoryDir(box.cwd), ".git"))).toBe(false);
    expect(existsSync(lockDir(memoryDir(box.cwd)))).toBe(false);
  });

  test("does not count the dreams' own sessions", async () => {
    addSessions(2);
    box.addSession("d", `${MARK} headless`);
    expect(await runDream()).toContain("2 sessions < 3");
  });

  test("refuses while another dream holds the lock", async () => {
    const lock = lockDir(memoryDir(box.cwd));

    mkdirSync(lock, { recursive: true });
    expect(await runDream()).toContain("another dream is running");
    expect(existsSync(lock)).toBe(true);
  });

  test("waits for a live run", async () => {
    const memory = memoryDir(box.cwd);

    takeLock(memory, process.pid);
    expect(await runDream()).toContain("another dream is running");
    expect(lockOwner(memory)).toBe(process.pid);
  });

  test("runs the agent in the worktree and parks the result", async () => {
    addSessions(3);

    let digests = "";
    const out = await runDream({
      agent: (ws) => {
        digests = ws.digests;

        return ["sh", "-c", 'printf %s "$DREAM_RUNNING" > note.md; echo Noted. > DREAM_REPORT.md'];
      },
    });
    const memory = memoryDir(box.cwd);

    expect(out).toContain("parked on branch");
    expect(gitIn(memory, "show", `${BRANCH}:note.md`)).toBe("1");
    expect(gitIn(memory, "log", "-1", "--format=%s", BRANCH)).toBe("Noted.");
    expect(readdirSync(digests)).toHaveLength(3);
    expect(existsSync(lockDir(memory))).toBe(false);
  });

  test("holds the lock under its own pid while the agent works", async () => {
    addSessions(3);

    let owner: number | null = null;

    await runDream({
      agent: (ws) => {
        owner = lockOwner(ws.memory);

        return ["true"];
      },
    });
    expect(owner as number | null).toBe(process.pid);
  });

  test("the lock's age counts from the agent's start", async () => {
    addSessions(3);

    const lock = lockDir(memoryDir(box.cwd));
    const stamp = join(box.root, "mtime");

    await runDream({
      agent: () => {
        setMtime(lock, Date.now() - 3_600_000);

        return [
          process.execPath,
          "-e",
          `require('fs').writeFileSync(${JSON.stringify(stamp)}, String(require('fs').statSync(${JSON.stringify(lock)}).mtimeMs))`,
        ];
      },
    });
    expect(Date.now() - Number(readFileSync(stamp, "utf8"))).toBeLessThan(60_000);
  });

  test("stops an agent that runs past the timeout", async () => {
    addSessions(3);

    const started = Date.now();
    const out = await runDream({
      timeoutMs: 2_000,
      agent: () => ["sh", "-c", "echo x > note.md; sleep 60"],
    });

    expect(Date.now() - started).toBeLessThan(10_000);
    expect(out).toContain("stopped it");
    expect(out).toContain("parked on branch");
    expect(existsSync(lockDir(memoryDir(box.cwd)))).toBe(false);
  });

  test("releases the lock when preparing fails", async () => {
    const file = join(box.root, "not-a-folder");

    writeFileSync(file, "");
    process.env.DREAM_MEMORY_DIR = file;
    process.env.DREAM_MIN_SESSIONS = "0";
    await expect(runDream()).rejects.toThrow();
    expect(existsSync(lockDir(file))).toBe(false);
  });

  test("stops its agent when it is terminated", async () => {
    const bin = join(box.root, "bin");
    const pidFile = join(box.root, "agent.pid");

    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 60\n`);
    chmodSync(join(bin, "claude"), 0o755);

    const child = Bun.spawn([process.execPath, CLI, "run", box.cwd], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DREAM_MIN_SESSIONS: "0" },
      stdout: "ignore",
      stderr: "ignore",
    });
    const deadline = Date.now() + 20_000;

    while (!(existsSync(pidFile) && statSync(pidFile).size > 0) && Date.now() < deadline) {
      await Bun.sleep(50);
    }

    const agent = Number(readFileSync(pidFile, "utf8"));

    child.kill("SIGTERM");
    await child.exited;
    await Bun.sleep(200);
    expect(isAlive(agent)).toBe(false);
    expect(existsSync(lockDir(memoryDir(box.cwd)))).toBe(false);
  }, 30_000);
});
