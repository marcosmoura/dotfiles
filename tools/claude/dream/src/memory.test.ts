import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { BRANCH, cacheDir, memoryDir } from "./config";
import { takeLock } from "./lock";
import {
  apply,
  finish,
  isPending,
  isWork,
  lastDream,
  prepare,
  status,
  workDir,
  type Workspace,
} from "./memory";
import { deadPid, gitIn, useSandbox } from "./testing";

const box = useSandbox();

const read = (path: string): string => readFileSync(path, "utf8");

function seed(files: Record<string, string>): string {
  const memory = memoryDir(box.cwd);

  mkdirSync(memory, { recursive: true });

  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(memory, name), content);
  }

  return memory;
}

/** Prepares a dream, lets a fake agent write `files` (null deletes) and the report, finishes. */
function dream(
  files: Record<string, string | null> = {},
  report: string | null = "Merged.",
): string {
  const { memory, work } = prepare(box.cwd);

  for (const [name, content] of Object.entries(files)) {
    if (content === null) {
      unlinkSync(join(work, name));
    } else {
      writeFileSync(join(work, name), content);
    }
  }

  if (report !== null) {
    writeFileSync(join(work, "DREAM_REPORT.md"), `${report}\n`);
  }

  finish(memory);

  return memory;
}

describe("lastDream", () => {
  test("is zero when missing or corrupt, and reads the stored seconds as ms", () => {
    const memory = join(box.root, "m");

    expect(lastDream(memory)).toBe(0);
    mkdirSync(join(memory, ".git", "dream"), { recursive: true });
    writeFileSync(join(memory, ".git", "dream", "last"), "soon");
    expect(lastDream(memory)).toBe(0);
    writeFileSync(join(memory, ".git", "dream", "last"), "1234.5");
    expect(lastDream(memory)).toBe(1_234_500);
  });
});

describe("prepare", () => {
  test("versions the memory folder and opens a worktree on the dream branch", () => {
    const seeded = seed({ "MEMORY.md": "# Memory index\n- [a](a.md)\n", "a.md": "fact\n" });

    box.addSession("s1", "remember this");

    const before = Date.now();
    const { memory, work, digests }: Workspace = prepare(box.cwd);

    expect(memory).toBe(seeded);
    expect(gitIn(memory, "log", "-1", "--format=%s")).toBe("session writes");
    expect(gitIn(memory, "config", "--local", "user.name")).toBe("dream");
    expect(read(join(memory, ".git", "info", "attributes"))).toContain("MEMORY.md merge=union\n");
    expect(lastDream(memory)).toBeGreaterThanOrEqual(before - 1);
    expect(work).toBe(workDir(memory));
    expect(gitIn(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe(BRANCH);
    expect(read(join(work, "a.md"))).toBe("fact\n");

    const files = readdirSync(digests);

    expect(files).toHaveLength(1);
    expect(read(join(digests, files[0]!))).toContain("USER: remember this");
    expect(isPending(memory)).toBe(true);
  });

  test("makes an empty start commit in an empty folder", () => {
    const { memory } = prepare(box.cwd);

    expect(gitIn(memory, "log", "--format=%s")).toBe("memory start");
  });

  test("keeps an existing git identity", () => {
    const memory = seed({ "MEMORY.md": "x\n" });

    gitIn(memory, "init", "-q");
    gitIn(memory, "config", "user.name", "Me");
    prepare(box.cwd);
    expect(gitIn(memory, "config", "--local", "user.name")).toBe("Me");
    expect(gitIn(memory, "config", "--local", "user.email")).toBe("dream@localhost");
  });

  test("does not repeat the attributes line on later dreams", () => {
    const memory = dream();

    prepare(box.cwd);
    expect(read(join(memory, ".git", "info", "attributes")).match(/merge=union/g)).toHaveLength(1);
  });

  test("exports only the sessions since the last dream", () => {
    const memory = seed({ "MEMORY.md": "x\n" });

    gitIn(memory, "init", "-q");
    mkdirSync(join(memory, ".git", "dream"));
    writeFileSync(join(memory, ".git", "dream", "last"), String(Date.now() / 1000 - 100));
    box.addSession("before", "old", Date.now() - 200_000);
    box.addSession("after", "new", Date.now() - 10_000);
    expect(readdirSync(prepare(box.cwd).digests).map((f) => f.split("_")[1])).toEqual(["after.md"]);
  });

  test("looks back one week without a previous dream", () => {
    box.addSession("recent", "x", Date.now() - 3 * 86_400_000);
    box.addSession("ancient", "y", Date.now() - 8 * 86_400_000);
    expect(readdirSync(prepare(box.cwd).digests).map((f) => f.split("_")[1])).toEqual([
      "recent.md",
    ]);
  });

  test("replaces a leftover work folder that is not a worktree", () => {
    const memory = seed({ "MEMORY.md": "x\n" });

    mkdirSync(workDir(memory), { recursive: true });
    writeFileSync(join(workDir(memory), "junk"), "left from a crash");

    const { work } = prepare(box.cwd);

    expect(gitIn(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe(BRANCH);
    expect(existsSync(join(work, "junk"))).toBe(false);
  });

  test("works after the memory folder was deleted and recreated", () => {
    const { memory, work } = prepare(box.cwd);

    rmSync(memory, { recursive: true });
    seed({ "MEMORY.md": "x\n" });
    prepare(box.cwd);
    expect(isWork(memory, work)).toBe(true);
  });

  test("refuses to touch a pending dream", () => {
    const { memory, work } = prepare(box.cwd);

    writeFileSync(join(work, "a.md"), "in progress\n");
    expect(() => prepare(box.cwd)).toThrow("already pending");
    expect(isWork(memory, work)).toBe(true);
    expect(read(join(work, "a.md"))).toBe("in progress\n");
  });
});

describe("finish", () => {
  test("parks the changes on the branch with the report as the message", () => {
    seed({ "MEMORY.md": "# idx\n" });

    const memory = dream({ "new.md": "insight\n" }, "Added one insight.");

    expect(isPending(memory)).toBe(true);
    expect(gitIn(memory, "log", "-1", "--format=%B", BRANCH)).toBe("Added one insight.");
    expect(gitIn(memory, "ls-tree", "--name-only", BRANCH).split("\n")).toEqual([
      "MEMORY.md",
      "new.md",
    ]);
    expect(existsSync(workDir(memory))).toBe(false);
    expect(existsSync(join(memory, "new.md"))).toBe(false);
  });

  test("uses a placeholder message without a report", () => {
    seed({ "MEMORY.md": "# idx\n" });

    const memory = dream({ "MEMORY.md": "# idx\nmore\n" }, null);

    expect(gitIn(memory, "log", "-1", "--format=%s", BRANCH)).toBe("dream: (no report written)");
  });

  test("deletes the branch when nothing changed", () => {
    const { memory, work } = prepare(box.cwd);

    writeFileSync(join(work, "DREAM_REPORT.md"), "Nothing to do.");
    expect(finish(memory)).toContain("nothing pending");
    expect(isPending(memory)).toBe(false);
    expect(existsSync(work)).toBe(false);
  });

  test("says where the dream is parked", () => {
    const { memory, work } = prepare(box.cwd);

    writeFileSync(join(work, "x.md"), "x");
    expect(finish(memory)).toContain(`parked on branch ${BRANCH} in ${memory}`);
  });

  test("cleans up a broken worktree", () => {
    const { memory, work } = prepare(box.cwd);

    unlinkSync(join(work, ".git"));
    expect(finish(memory)).toContain("nothing pending");
    expect(isPending(memory)).toBe(false);
    expect(existsSync(work)).toBe(false);
  });
});

describe("status", () => {
  test("without a pending dream", () => {
    const memory = seed({ "MEMORY.md": "x\n" });

    expect(status(memory)).toBe(`No dream is pending in ${memory}.`);
    expect(isPending(join(box.root, "not-a-repo"))).toBe(false);
  });

  test("shows the report, the changed files and the diff command", () => {
    seed({ "MEMORY.md": "# idx\n" });

    const memory = dream({ "insight.md": "x\n" }, "Learned a thing.");
    const out = status(memory);

    expect(out).toMatch(/^Dream of \d{4}-\d\d-\d\d \d\d:\d\d\n\nLearned a thing\./);
    expect(out).toContain("Changed files:\n");
    expect(out).toContain("insight.md");
    expect(out).toContain(`Full diff: git -C ${memory} diff HEAD...${BRANCH}`);
  });
});

describe("apply", () => {
  test("refuses when nothing is pending", () => {
    const memory = seed({ "MEMORY.md": "x\n" });

    expect(() => apply(memory, ["all"])).toThrow("No dream is pending");
  });

  test("waits for a running dream and leaves its edits alone", () => {
    seed({ "MEMORY.md": "# idx\n", "a.md": "a\n" });

    const { memory, work } = prepare(box.cwd);

    writeFileSync(join(work, "a.md"), "half done\n");
    expect(takeLock(memory)).toBe(true);
    expect(() => apply(memory, ["all"])).toThrow("still running");
    expect(isWork(memory, work)).toBe(true);
    expect(read(join(work, "a.md"))).toBe("half done\n");
    expect(read(join(memory, "a.md"))).toBe("a\n");
  });

  test("clears a killed run's lock and resolves its dream", () => {
    seed({ "MEMORY.md": "# idx\n", "a.md": "a\n" });

    const { memory, work } = prepare(box.cwd);

    writeFileSync(join(work, "a.md"), "changed\n");
    expect(takeLock(memory, deadPid())).toBe(true);
    expect(apply(memory, ["all"])).toStartWith("dream approved");
    expect(read(join(memory, "a.md"))).toBe("changed\n");
    expect(existsSync(join(cacheDir(memory), "lock"))).toBe(false);
  });

  test("none discards the dream", () => {
    seed({ "MEMORY.md": "# idx\n", "a.md": "a\n" });

    const memory = dream({ "a.md": "changed\n" });

    expect(apply(memory, ["none"])).toBe("Rejected; memory unchanged.");
    expect(isPending(memory)).toBe(false);
    expect(read(join(memory, "a.md"))).toBe("a\n");
  });

  test("no choice means none", () => {
    const memory = dream({ "a.md": "a\n" });

    expect(apply(memory, [])).toBe("Rejected; memory unchanged.");
  });

  test("commits what sessions wrote while the dream was pending", () => {
    seed({ "MEMORY.md": "# idx\n" });

    const memory = dream({ "d.md": "d\n" });

    writeFileSync(join(memory, "session.md"), "written by a later session\n");
    apply(memory, ["none"]);
    expect(gitIn(memory, "log", "-1", "--format=%s")).toBe("session writes");
    expect(gitIn(memory, "status", "--porcelain")).toBe("");
  });

  test("all merges the dream", () => {
    seed({ "MEMORY.md": "# idx\n", "a.md": "a\n", "gone.md": "g\n" });

    const memory = dream({ "a.md": "changed\n", "gone.md": null, "new.md": "n\n" });

    expect(apply(memory, ["all"])).toStartWith("dream approved");
    expect(read(join(memory, "a.md"))).toBe("changed\n");
    expect(existsSync(join(memory, "gone.md"))).toBe(false);
    expect(read(join(memory, "new.md"))).toBe("n\n");
    expect(isPending(memory)).toBe(false);
  });

  test("all keeps both sides of index edits", () => {
    seed({ "MEMORY.md": "# idx\n- a\n" });

    const memory = dream({ "MEMORY.md": "# idx\n- a (tidied)\n" });

    writeFileSync(join(memory, "MEMORY.md"), "# idx\n- a\n- b from a session\n");
    apply(memory, ["all"]);
    expect(read(join(memory, "MEMORY.md"))).toContain("- a (tidied)");
    expect(read(join(memory, "MEMORY.md"))).toContain("- b from a session");
  });

  test("all aborts on a conflict and leaves the dream pending", () => {
    seed({ "MEMORY.md": "# idx\n", "a.md": "a\n" });

    const memory = dream({ "a.md": "dream version\n" });

    writeFileSync(join(memory, "a.md"), "session version\n");
    expect(() => apply(memory, ["all"])).toThrow("Merge conflict in: a.md.");
    expect(isPending(memory)).toBe(true);
    expect(read(join(memory, "a.md"))).toBe("session version\n");
    expect(gitIn(memory, "status", "--porcelain")).toBe("");
  });

  test("files takes only the chosen changes", () => {
    seed({ "MEMORY.md": "# idx\n", "a.md": "a\n", "gone.md": "g\n" });

    const memory = dream({ "a.md": "changed\n", "gone.md": null, "new.md": "n\n" });

    expect(apply(memory, ["new.md", "gone.md"])).toStartWith(
      "dream partly approved: new.md gone.md",
    );
    expect(read(join(memory, "a.md"))).toBe("a\n");
    expect(existsSync(join(memory, "gone.md"))).toBe(false);
    expect(read(join(memory, "new.md"))).toBe("n\n");
    expect(isPending(memory)).toBe(false);
  });

  test("the index alone unions session lines with the dream ones", () => {
    seed({ "MEMORY.md": "# idx\n- a\n", "a.md": "a\n" });

    const memory = dream({ "MEMORY.md": "# idx\n- a\n- c from dream\n", "a.md": "changed\n" });

    writeFileSync(join(memory, "MEMORY.md"), "# idx\n- a\n- b from session\n");
    apply(memory, ["MEMORY.md"]);
    expect(read(join(memory, "MEMORY.md"))).toContain("- b from session");
    expect(read(join(memory, "MEMORY.md"))).toContain("- c from dream");
    expect(read(join(memory, "a.md"))).toBe("a\n");
    expect(gitIn(memory, "status", "--porcelain")).toBe("");
    expect(readdirSync(cacheDir(memory)).filter((f) => f.startsWith("MEMORY."))).toEqual([]);
  });

  test("refuses files the dream left alone and keeps it pending", () => {
    seed({ "MEMORY.md": "# idx\n", "a.md": "a\n", "b.md": "b\n" });

    const memory = dream({ "b.md": "b by the dream\n" });

    writeFileSync(join(memory, "a.md"), "a by a later session\n");
    writeFileSync(join(memory, "s.md"), "new from a later session\n");
    expect(() => apply(memory, ["a.md", "s.md", "b.md"])).toThrow(
      /Not changed by the dream: a\.md s\.md\. .* It changed: b\.md/,
    );
    expect(isPending(memory)).toBe(true);
    expect(read(join(memory, "a.md"))).toBe("a by a later session\n");
    expect(read(join(memory, "b.md"))).toBe("b\n");
    expect(apply(memory, ["b.md"])).toStartWith("dream partly approved: b.md");
    expect(read(join(memory, "b.md"))).toBe("b by the dream\n");
    expect(read(join(memory, "s.md"))).toBe("new from a later session\n");
  });

  test("a rename is taken as the old and the new name", () => {
    seed({ "MEMORY.md": "# idx\n", "old.md": "a fact\n" });

    const memory = dream({ "old.md": null, "new.md": "a fact\n" });

    apply(memory, ["old.md", "new.md"]);
    expect(existsSync(join(memory, "old.md"))).toBe(false);
    expect(read(join(memory, "new.md"))).toBe("a fact\n");
  });

  test("takes names with glob characters literally and names git would quote", () => {
    seed({ "MEMORY.md": "# idx\n", "a.md": "a\n" });

    const memory = dream({ "[a].md": "bracketed\n", "café.md": "x\n", "a.md": "by the dream\n" });

    apply(memory, ["[a].md", "café.md"]);
    expect(read(join(memory, "[a].md"))).toBe("bracketed\n");
    expect(read(join(memory, "café.md"))).toBe("x\n");
    expect(read(join(memory, "a.md"))).toBe("a\n");
  });

  test("files a session already matched still resolve the dream", () => {
    seed({ "MEMORY.md": "# idx\n", "a.md": "a\n" });

    const memory = dream({ "a.md": "same\n", "new.md": "n\n" });

    writeFileSync(join(memory, "a.md"), "same\n");
    expect(apply(memory, ["a.md"])).toContain("memory unchanged");
    expect(isPending(memory)).toBe(false);
    expect(existsSync(join(memory, "new.md"))).toBe(false);
  });

  test("undoes a partial apply when the index cannot be merged", () => {
    seed({ "MEMORY.md": "# idx\n", "a.md": "a\n" });

    const memory = dream({ "a.md": "changed\n", "MEMORY.md": "# idx\n- x\n" });

    unlinkSync(join(memory, "MEMORY.md"));
    expect(() => apply(memory, ["a.md", "MEMORY.md"])).toThrow("Could not merge MEMORY.md");
    expect(isPending(memory)).toBe(true);
    expect(read(join(memory, "a.md"))).toBe("a\n");
    expect(gitIn(memory, "status", "--porcelain")).toBe("");
  });
});

describe("an abandoned dream", () => {
  test("can be rejected, and a new one started", () => {
    const { memory, work } = prepare(box.cwd);

    expect(apply(memory, ["none"])).toBe("Rejected; memory unchanged.");
    expect(isPending(memory)).toBe(false);
    expect(existsSync(work)).toBe(false);
    prepare(box.cwd);
  });

  test("with edits can be rejected", () => {
    seed({ "MEMORY.md": "# idx\n", "a.md": "a\n" });

    const { memory, work } = prepare(box.cwd);

    writeFileSync(join(work, "a.md"), "changed\n");
    expect(apply(memory, ["none"])).toBe("Rejected; memory unchanged.");
    expect(isPending(memory)).toBe(false);
    expect(read(join(memory, "a.md"))).toBe("a\n");
  });

  test("with edits can be approved", () => {
    seed({ "MEMORY.md": "# idx\n", "a.md": "a\n" });

    const { memory, work } = prepare(box.cwd);

    writeFileSync(join(work, "a.md"), "changed\n");
    expect(apply(memory, ["all"])).toStartWith("dream approved");
    expect(read(join(memory, "a.md"))).toBe("changed\n");
    expect(existsSync(work)).toBe(false);
  });

  test("without edits resolves when approved", () => {
    const { memory } = prepare(box.cwd);

    expect(apply(memory, ["all"])).toBe("The dream changed nothing; nothing pending.");
    expect(isPending(memory)).toBe(false);
  });
});
