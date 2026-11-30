/** A failure the user should read: the CLI prints the message and exits 1, with no stack. */
export class DreamError extends Error {}

export type GitResult = { ok: boolean; stdout: string; stderr: string };

export function tryGit(cwd: string, ...args: string[]): GitResult {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args], {
    // Without it Bun passes the environment the process started with.
    env: process.env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  return {
    ok: result.exitCode === 0,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
  };
}

/** Runs git in `cwd` and returns its trimmed output; a non-zero exit throws. */
export function git(cwd: string, ...args: string[]): string {
  const result = tryGit(cwd, ...args);

  if (!result.ok) {
    throw new DreamError(`git ${args.join(' ')}: ${result.stderr}`);
  }

  return result.stdout;
}

/** The paths printed by a `git … -z --name-only`, which git never quotes. */
export function pathList(output: string): Set<string> {
  return new Set(output.split('\0').filter(Boolean));
}
