import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";

import { cacheDir, CLI, command, memoryDir, settings } from "./config";
import { isRunning } from "./lock";
import { isPending, lastDream, status } from "./memory";

/** The part of a SessionStart or SessionEnd hook's stdin this plugin reads. */
export type HookInput = { cwd: string; transcript?: string };

export function parseHookInput(text: string): HookInput {
  let data: { cwd?: unknown; transcript_path?: unknown } = {};

  try {
    const value: unknown = JSON.parse(text || "{}");

    if (typeof value === "object" && value !== null) {
      data = value;
    }
  } catch {
    // A hook without input still gets the process's folder.
  }

  return {
    cwd: typeof data.cwd === "string" && data.cwd ? data.cwd : process.cwd(),
    transcript:
      typeof data.transcript_path === "string" && data.transcript_path
        ? data.transcript_path
        : undefined,
  };
}

/**
 * Session start: tells the agent about a dream that is running or waiting for review. Returns the
 * context to add to the session; empty when there is nothing to say.
 */
export function hookStart({ cwd, transcript }: HookInput): string {
  if (process.env.DREAM_RUNNING) {
    return "";
  }

  const memory = memoryDir(cwd, transcript);

  if (!isPending(memory)) {
    return "";
  }

  if (isRunning(memory)) {
    return (
      "A memory consolidation (dream) is in progress for this project. Do not run its apply " +
      "command; it will ask for review once it finishes."
    );
  }

  return (
    "DREAM PENDING REVIEW. A background memory consolidation is waiting for the user's approval. " +
    "In your first reply, before anything else: show the user the report below, ask approve all / " +
    "approve some (which files) / reject, and only after the answer run " +
    `\`${command("apply", memory)} all|none|FILE...\`.\n\n${status(memory)}`
  );
}

export type Launch = (args: string[], log: string) => void;

/**
 * Session end: starts a background dream when one is due. Only cheap checks run here, since the
 * hook has seconds to return; the session count is gated by the run itself.
 */
export function hookEnd({ cwd, transcript }: HookInput, launch: Launch = launchRun): boolean {
  if (process.env.DREAM_RUNNING) {
    return false;
  }

  const memory = memoryDir(cwd, transcript);
  const hoursSince = (Date.now() - lastDream(memory)) / 3_600_000;

  if (
    !existsSync(join(memory, "MEMORY.md")) ||
    isPending(memory) ||
    hoursSince < settings().minHours
  ) {
    return false;
  }

  launch(["run", cwd, ...(transcript ? [transcript] : [])], join(cacheDir(memory), "dream.log"));

  return true;
}

/**
 * Starts `cli.ts run` in a session of its own, so it outlives the hook and Claude Code, appending
 * its output to the dream's log. `program` is replaceable for tests.
 */
export function launchRun(
  args: string[],
  log: string,
  program: string[] = [process.execPath, CLI],
): void {
  const [file = process.execPath, ...prefix] = program;

  mkdirSync(dirname(log), { recursive: true });

  const out = openSync(log, "a");

  try {
    spawn(file, [...prefix, ...args], {
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, DREAM_RUNNING: "1" },
    }).unref();
  } finally {
    // The child has its own copy of the handle.
    closeSync(out);
  }
}
