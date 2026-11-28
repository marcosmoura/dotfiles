import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { BRANCH, cacheDir, FIRST_LOOKBACK_MS, memoryDir, quote } from "./config";
import { DreamError, git, pathList, tryGit } from "./git";
import { isRunning, releaseLock } from "./lock";
import { exportDigests, listSessions, type Session } from "./sessions";

export type Workspace = {
  /** The memory folder, a git repository whose HEAD is what Claude Code reads. */
  memory: string;
  /** A worktree of the memory on BRANCH: the only place a dream edits. */
  work: string;
  /** One digest per session since the last dream. */
  digests: string;
};

const REPORT = "DREAM_REPORT.md";
const INDEX = "MEMORY.md";

export function workDir(memory: string): string {
  return join(cacheDir(memory), "work");
}

export function digestDir(memory: string): string {
  return join(cacheDir(memory), "sessions");
}

/** A dream is pending from the moment its branch exists until it is applied or rejected. */
export function isPending(memory: string): boolean {
  return (
    existsSync(join(memory, ".git")) && tryGit(memory, "branch", "--list", BRANCH).stdout !== ""
  );
}

/** When the last dream started, in ms; 0 when there was none. */
export function lastDream(memory: string): number {
  try {
    // Seconds, as the Python version wrote them, so existing memory folders keep their timer.
    const seconds = Number(readFileSync(join(memory, ".git", "dream", "last"), "utf8"));

    return Number.isFinite(seconds) ? seconds * 1000 : 0;
  } catch {
    return 0;
  }
}

/** The start of the window a dream reads sessions from. */
export function dreamSince(memory: string): number {
  return lastDream(memory) || Date.now() - FIRST_LOOKBACK_MS;
}

/**
 * Versions the memory folder, opens a worktree of it on BRANCH and exports the sessions since the
 * last dream (`sessions`, when the caller already listed them).
 */
export function prepare(cwd: string, transcript?: string, sessions?: Session[]): Workspace {
  const memory = memoryDir(cwd, transcript);

  // Never touch a dream in progress or awaiting review.
  if (isPending(memory)) {
    throw new DreamError(`A dream is already pending in ${memory}; review it first.`);
  }

  mkdirSync(memory, { recursive: true });

  if (!existsSync(join(memory, ".git"))) {
    git(memory, "init", "-q");
  }

  // A session and a dream both add index lines: keep both sides when merging.
  ensureLine(join(memory, ".git", "info", "attributes"), `${INDEX} merge=union`);

  for (const [key, value] of [
    ["user.name", "dream"],
    ["user.email", "dream@localhost"],
  ] as const) {
    if (!tryGit(memory, "config", key).stdout) {
      git(memory, "config", key, value);
    }
  }

  commitSessionWrites(memory);

  if (!tryGit(memory, "rev-parse", "-q", "--verify", "HEAD").ok) {
    git(memory, "commit", "-q", "--allow-empty", "-m", "memory start");
  }

  const since = dreamSince(memory);

  // Stamped at the start: a failed dream still waits a full interval before the next one.
  mkdirSync(join(memory, ".git", "dream"), { recursive: true });
  writeFileSync(join(memory, ".git", "dream", "last"), String(Date.now() / 1000));

  const work = workDir(memory);

  dropWork(memory);
  git(memory, "worktree", "add", "-q", "-b", BRANCH, work);
  exportDigests(sessions ?? listSessions(cwd, since, transcript), digestDir(memory));

  return { memory, work, digests: digestDir(memory) };
}

/** Commits the edits that sessions wrote straight into the memory folder. */
function commitSessionWrites(memory: string): void {
  git(memory, "add", "-A");

  if (git(memory, "status", "--porcelain")) {
    git(memory, "commit", "-q", "-m", "session writes");
  }
}

/** Whether `work` is a live worktree of `memory`, not a leftover folder git would walk up from. */
export function isWork(memory: string, work: string): boolean {
  if (statSync(work, { throwIfNoEntry: false })?.isDirectory() !== true) {
    return false;
  }

  return (
    tryGit(work, "rev-parse", "--show-toplevel").stdout === realpath(work) &&
    tryGit(work, "rev-parse", "--path-format=absolute", "--git-common-dir").stdout ===
      realpath(join(memory, ".git"))
  );
}

/** Removes the work folder, worktree or leftover, so BRANCH can be added or deleted. */
function dropWork(memory: string): void {
  const work = workDir(memory);

  tryGit(memory, "worktree", "remove", "--force", work);
  rmSync(work, { recursive: true, force: true });
  git(memory, "worktree", "prune");
}

/**
 * Commits the work folder's edits onto BRANCH, with the report as the message, and drops the
 * folder. A dream that changed nothing loses its branch. Returns whether a dream is pending.
 */
function park(memory: string): boolean {
  const work = workDir(memory);
  let changed = false;

  if (isWork(memory, work)) {
    const report = join(work, REPORT);
    const message = existsSync(report) ? readFileSync(report, "utf8").trim() : "";

    rmSync(report, { force: true });
    git(work, "add", "-A");
    changed = git(work, "status", "--porcelain") !== "";

    if (changed) {
      git(work, "commit", "-q", "-m", message || "dream: (no report written)");
    }
  }

  dropWork(memory);

  if (
    !changed &&
    isPending(memory) &&
    git(memory, "rev-list", "--count", `HEAD..${BRANCH}`) === "0"
  ) {
    git(memory, "branch", "-D", BRANCH);
  }

  return isPending(memory);
}

/** Parks a dream for review and releases an interactive /dream's lock (a run releases its own). */
export function finish(memory: string): string {
  try {
    return park(memory)
      ? `dream parked on branch ${BRANCH} in ${memory}; nothing is live until approved.`
      : "dream: nothing worth changing; nothing pending.";
  } finally {
    releaseLock(memory);
  }
}

export function status(memory: string): string {
  if (!isPending(memory)) {
    return `No dream is pending in ${memory}.`;
  }

  const report = git(
    memory,
    "log",
    "-1",
    "--date=format:%Y-%m-%d %H:%M",
    "--format=Dream of %cd%n%n%B",
    BRANCH,
  );
  const files = git(memory, "diff", "--stat", `HEAD...${BRANCH}`);

  return [
    report,
    `Changed files:\n${files}`,
    `Full diff: git -C ${quote(memory)} diff HEAD...${BRANCH}`,
  ].join("\n\n");
}

/** Applies what the user approved: `all`, `none`, or the listed files. */
export function apply(memory: string, choice: string[]): string {
  const reject = choice.length === 0 || (choice.length === 1 && choice[0] === "none");
  const all = choice.length === 1 && choice[0] === "all";

  if (!isPending(memory)) {
    throw new DreamError(`No dream is pending in ${memory}.`);
  }

  if (isRunning(memory)) {
    throw new DreamError("A dream is still running for this memory; try again when it finishes.");
  }

  // Abandoned before finish: keep its edits, or drop it if it made none.
  if (!park(memory)) {
    return reject ? "Rejected; memory unchanged." : "The dream changed nothing; nothing pending.";
  }

  commitSessionWrites(memory);

  if (reject) {
    git(memory, "branch", "-D", BRANCH);

    return "Rejected; memory unchanged.";
  }

  if (all) {
    mergeAll(memory);
  } else if (!applyFiles(memory, choice)) {
    git(memory, "branch", "-D", BRANCH);

    return "The approved files already match the dream; memory unchanged.";
  }

  git(memory, "branch", "-D", BRANCH);

  return git(memory, "log", "-1", "--stat", "--format=%s");
}

function mergeAll(memory: string): void {
  if (tryGit(memory, "merge", "--no-ff", "-q", "-m", "dream approved", BRANCH).ok) {
    return;
  }

  const conflicts = [
    ...pathList(tryGit(memory, "diff", "-z", "--name-only", "--diff-filter=U").stdout),
  ];

  tryGit(memory, "merge", "--abort");

  throw new DreamError(
    `Merge conflict in: ${conflicts.join(" ")}. Nothing applied; the dream is still pending. ` +
      "Resolve by approving files one by one.",
  );
}

/** Takes the dream's version of each file. Returns false when that changed nothing. */
function applyFiles(memory: string, files: string[]): boolean {
  const onBranch = pathList(git(memory, "ls-tree", "-r", "-z", "--name-only", BRANCH));
  const base = git(memory, "merge-base", "HEAD", BRANCH);
  // A file the dream left alone keeps what sessions wrote since: never restore or delete it.
  const changed = pathList(git(memory, "diff", "--no-renames", "-z", "--name-only", base, BRANCH));
  const unknown = files.filter((file) => !changed.has(file));

  if (unknown.length > 0) {
    throw new DreamError(
      `Not changed by the dream: ${unknown.join(" ")}. Nothing applied; the dream is still ` +
        `pending. It changed: ${[...changed].sort().join(" ")}`,
    );
  }

  for (const file of files) {
    if (file === INDEX && onBranch.has(file)) {
      mergeIndex(memory, base);
    } else if (onBranch.has(file)) {
      git(memory, "--literal-pathspecs", "checkout", BRANCH, "--", file);
    } else {
      git(memory, "--literal-pathspecs", "rm", "-q", "--ignore-unmatch", "--", file);
    }
  }

  if (!git(memory, "status", "--porcelain")) {
    // Sessions made the same changes since.
    return false;
  }

  git(memory, "commit", "-q", "-m", `dream partly approved: ${files.join(" ")}`);

  return true;
}

/** Unions the dream's index lines with the ones sessions added since it started. */
function mergeIndex(memory: string, base: string): void {
  const dir = cacheDir(memory);
  const ours = join(memory, INDEX);
  const baseFile = join(dir, "MEMORY.base");
  const theirsFile = join(dir, "MEMORY.theirs");

  mkdirSync(dir, { recursive: true });
  writeFileSync(baseFile, `${tryGit(memory, "show", `${base}:${INDEX}`).stdout}\n`);
  writeFileSync(theirsFile, `${git(memory, "show", `${BRANCH}:${INDEX}`)}\n`);

  // --union never conflicts: any failure is an error, like a session having deleted the index.
  const merged =
    existsSync(ours) && tryGit(memory, "merge-file", "--union", ours, baseFile, theirsFile).ok;

  rmSync(baseFile, { force: true });
  rmSync(theirsFile, { force: true });

  if (!merged) {
    // Session writes are committed: drop the files applied so far.
    git(memory, "reset", "-q", "--hard", "HEAD");

    throw new DreamError(`Could not merge ${INDEX}; nothing applied, the dream is still pending.`);
  }

  git(memory, "add", INDEX);
}

function ensureLine(path: string, line: string): void {
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";

  if (!text.split("\n").includes(line)) {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`);
  }
}

function realpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
