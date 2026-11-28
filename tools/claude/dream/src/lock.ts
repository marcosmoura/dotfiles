import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { cacheDir, LOCK_MS } from "./config";

/**
 * One dream per memory folder. The lock is a directory (mkdir is atomic); a headless run writes
 * its pid inside, an interactive /dream leaves it empty and releases it at finish.
 */
export function lockDir(memory: string): string {
  return join(cacheDir(memory), "lock");
}

/** The pid of the run holding the lock; null for an interactive /dream or no lock. */
export function lockOwner(memory: string): number | null {
  try {
    const pid = Number(readFileSync(join(lockDir(memory), "pid"), "utf8").trim());

    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    // EPERM: alive, owned by another user.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Whether a dream holds the lock: taken under LOCK_MS ago (no run outlives its agent timeout)
 * and, for a run, by a live process. A lock left by a killed run or an abandoned /dream is removed.
 */
export function isRunning(memory: string): boolean {
  const lock = lockDir(memory);
  const stat = statSync(lock, { throwIfNoEntry: false });

  if (!stat) {
    return false;
  }

  const owner = lockOwner(memory);

  if (Date.now() - stat.mtimeMs < LOCK_MS && (owner === null || isAlive(owner))) {
    return true;
  }

  // Remove it only if no other run took it over between the two reads.
  if (statSync(lock, { throwIfNoEntry: false })?.ino === stat.ino && lockOwner(memory) === owner) {
    rmSync(lock, { recursive: true, force: true });
  }

  return false;
}

export function takeLock(memory: string, pid?: number): boolean {
  const lock = lockDir(memory);

  mkdirSync(cacheDir(memory), { recursive: true });

  if (isRunning(memory)) {
    return false;
  }

  try {
    mkdirSync(lock);
  } catch {
    return false;
  }

  if (pid !== undefined) {
    writeFileSync(join(lock, "pid"), String(pid));
  }

  return true;
}

/** Releases the lock only when its holder is the caller: `pid` for a run, none for a /dream. */
export function releaseLock(memory: string, pid?: number): void {
  if (statSync(lockDir(memory), { throwIfNoEntry: false })?.isDirectory() !== true) {
    return;
  }

  if (lockOwner(memory) === (pid ?? null)) {
    rmSync(lockDir(memory), { recursive: true, force: true });
  }
}

/** Restarts the lock's age, so a slow session export does not eat into the agent's time. */
export function touchLock(memory: string): void {
  const now = new Date();

  utimesSync(lockDir(memory), now, now);
}
