import { spawn } from 'node:child_process';

import { AGENT_TIMEOUT_MS, MARK, memoryDir, settings, SKILL } from './config';
import { releaseLock, takeLock, touchLock } from './lock';
import { dreamSince, finish, prepare, type Workspace } from './memory';
import { listSessions } from './sessions';

export type Agent = (workspace: Workspace) => string[];

export type RunOptions = {
  /** The headless agent's command line. */
  agent?: Agent;
  timeoutMs?: number;
  log?: (message: string) => void;
};

export function prompt({ work, digests }: Workspace): string {
  return (
    `${MARK} Follow the instructions in ${SKILL} as a HEADLESS dream. ` +
    `Working copy of the memory to edit: ${work}. Session digests to read: ${digests}. ` +
    `Edit only files inside ${work}. Do not run git. Finish by writing ${work}/DREAM_REPORT.md. ` +
    'Ask nothing; nobody is watching.'
  );
}

/** `claude -p`, allowed to read anything but to edit only the worktree, with no other shell. */
export function claudeAgent(workspace: Workspace): string[] {
  const { model, effort } = settings();

  return [
    'claude',
    '-p',
    prompt(workspace),
    '--model',
    model,
    '--effort',
    effort,
    '--no-session-persistence',
    '--permission-mode',
    'default',
    '--add-dir',
    workspace.work,
    workspace.digests,
    '--allowedTools',
    'Read',
    'Glob',
    'Grep',
    // `//` starts an absolute path in a permission rule.
    `Edit(/${workspace.work}/**)`,
    'Bash(ls:*)',
  ];
}

/**
 * A background dream: gate on the session count, prepare, let the agent edit the worktree, park
 * the result for review. Holds the lock under this process's pid the whole time.
 */
export async function run(
  cwd: string,
  transcript?: string,
  options: RunOptions = {},
): Promise<number> {
  const { agent = claudeAgent, timeoutMs = AGENT_TIMEOUT_MS, log = console.log } = options;
  const memory = memoryDir(cwd, transcript);

  if (!takeLock(memory, process.pid)) {
    log('dream: another dream is running for this memory.');

    return 0;
  }

  try {
    const sessions = listSessions(cwd, dreamSince(memory), transcript);
    const { minSessions } = settings();

    if (sessions.length < minSessions) {
      log(`dream: skip, ${sessions.length} sessions < ${minSessions}.`);

      return 0;
    }

    const workspace = prepare(cwd, transcript, sessions);
    const argv = agent(workspace);

    // The lock's age counts from the agent's start, however long the export took.
    touchLock(memory);

    const outcome = await runAgent(argv, workspace.work, timeoutMs);

    if (outcome === 'timeout') {
      const limit =
        timeoutMs >= 60_000
          ? `${Math.round(timeoutMs / 60_000)} minutes`
          : `${Math.round(timeoutMs / 1000)} seconds`;

      log(`dream: the agent ran past ${limit}; stopped it.`);
    }

    if (outcome === 'signal') {
      // The dream stays abandoned: apply parks or drops whatever it left.
      log('dream: stopped by a signal.');

      return 1;
    }

    log(finish(memory));

    return 0;
  } finally {
    releaseLock(memory, process.pid);
  }
}

type Outcome = 'done' | 'timeout' | 'signal';

/** The agent has its own process group, so these never reach it: pass them on as a kill. */
const SIGNALS = ['SIGTERM', 'SIGHUP', 'SIGINT'] as const;

/**
 * Runs the agent in its own process group, so it can be stopped whole when it runs too long or
 * when this run is terminated.
 */
function runAgent(command: string[], cwd: string, timeoutMs: number): Promise<Outcome> {
  const [file, ...args] = command;

  if (!file) {
    return Promise.resolve('done');
  }

  return new Promise((resolve) => {
    const child = spawn(file, args, {
      cwd,
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, DREAM_RUNNING: '1' },
    });
    let outcome: Outcome = 'done';

    const stop = (reason: Outcome): void => {
      outcome = reason;

      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    };
    const onSignal = (): void => stop('signal');
    const timer = setTimeout(() => stop('timeout'), timeoutMs);

    for (const signal of SIGNALS) {
      process.once(signal, onSignal);
    }

    const done = (): void => {
      clearTimeout(timer);

      for (const signal of SIGNALS) {
        process.off(signal, onSignal);
      }

      resolve(outcome);
    };

    child.once('error', (error) => {
      console.error(`dream: could not start ${file}: ${error.message}`);
      done();
    });
    child.once('exit', done);
  });
}
