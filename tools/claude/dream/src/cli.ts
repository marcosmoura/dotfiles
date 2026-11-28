import { command, memoryDir } from "./config";
import { DreamError } from "./git";
import { hookEnd, hookStart, parseHookInput } from "./hooks";
import { releaseLock, takeLock } from "./lock";
import { apply, finish, isPending, prepare, status } from "./memory";
import { run } from "./run";

const USAGE = `dream: memory consolidation for Claude Code auto memory, applied only once approved

  dream hook-start              SessionStart hook: tell the session about a pending dream
  dream hook-end                SessionEnd hook: start a background dream when one is due
  dream start [CWD]             interactive /dream: prepare and print the paths to work in
  dream finish MEMORY_DIR       park the edited worktree on branch dream-pending
  dream status MEMORY_DIR       show the pending report and the changed files
  dream apply MEMORY_DIR all|none|FILE...
                                apply what the user approved
  dream where [CWD]             print the memory folder
  dream run CWD [TRANSCRIPT]    gate, prepare, run the headless agent and park its result

Settings (environment): DREAM_MIN_HOURS (24), DREAM_MIN_SESSIONS (3), DREAM_CLAUDE_MODEL (opus),
DREAM_CLAUDE_EFFORT (high), DREAM_MEMORY_DIR (the project's Claude Code memory folder).`;

export async function main(argv: string[]): Promise<number> {
  const [name, ...args] = argv;

  try {
    switch (name) {
      case undefined:
      case "--help":
      case "-h":
        return print(USAGE);
      case "hook-start":
        return print(hookStart(parseHookInput(await Bun.stdin.text())));
      case "hook-end":
        hookEnd(parseHookInput(await Bun.stdin.text()));

        return 0;
      case "start":
        return print(start(args[0] ?? process.cwd()));
      case "where":
        return print(memoryDir(args[0] ?? process.cwd()));
      case "run":
        if (!args[0]) {
          return usage();
        }

        return await run(args[0], args[1] || undefined);
    }

    const memory = args[0];

    if (!memory) {
      return usage();
    }

    switch (name) {
      case "finish":
        return print(finish(memory));
      case "status":
        return print(status(memory));
      case "apply":
        return print(apply(memory, args.slice(1)));
      default:
        return usage();
    }
  } catch (error) {
    if (error instanceof DreamError) {
      process.stderr.write(`dream: ${error.message}\n`);

      return 1;
    }

    throw error;
  }
}

/** An interactive /dream: takes the lock (released by finish) and prints where to work. */
export function start(cwd: string): string {
  const memory = memoryDir(cwd);

  if (isPending(memory)) {
    return `A dream is already pending. Review it first:\n\n${status(memory)}`;
  }

  if (!takeLock(memory)) {
    return "Another dream is running for this memory; try again when it finishes.";
  }

  try {
    const { work, digests } = prepare(cwd);

    return [
      `MEMORY_DIR=${memory}`,
      `WORK=${work}`,
      `SESSIONS=${digests}`,
      "Edit memory files in WORK only. Write WORK/DREAM_REPORT.md, then run:",
      command("finish", memory),
    ].join("\n");
  } catch (error) {
    releaseLock(memory);

    throw error;
  }
}

function print(text: string): number {
  if (text) {
    process.stdout.write(`${text}\n`);
  }

  return 0;
}

function usage(): number {
  process.stderr.write(`${USAGE}\n`);

  return 1;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
