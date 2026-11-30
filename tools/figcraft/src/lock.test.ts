import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { acquireAppLock } from './lock';

const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function lockDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'figcraft-mcp-lock-test-'));

  directories.push(directory);

  return directory;
}

describe('acquireAppLock', () => {
  test('allows one owner and releases the lock', async () => {
    const directory = await lockDirectory();

    const first = await acquireAppLock(47_800, directory);

    expect(first).not.toBeNull();

    expect(await acquireAppLock(47_800, directory)).toBeNull();

    await first?.release();
    expect(await acquireAppLock(47_800, directory)).not.toBeNull();
  });

  test('removes its exit listener on release', async () => {
    const directory = await lockDirectory();
    const baseline = process.listenerCount('exit');

    for (let cycle = 0; cycle < 20; cycle += 1) {
      const lock = await acquireAppLock(47_800, directory);

      expect(lock).not.toBeNull();
      expect(process.listenerCount('exit')).toBe(baseline + 1);
      await lock?.release();
    }

    expect(process.listenerCount('exit')).toBe(baseline);
  });

  test('reclaims a lock whose owner is gone', async () => {
    const directory = await lockDirectory();
    const path = join(directory, '47800.lock');

    await writeFile(path, '999999:stale\n');

    const lock = await acquireAppLock(47_800, directory);

    expect(lock).not.toBeNull();
    expect(await readFile(path, 'utf8')).toStartWith(`${process.pid}:`);

    await lock?.release();
  });

  test('does not take a lock owned by a live process', async () => {
    const directory = await lockDirectory();
    const path = join(directory, '47800.lock');

    await writeFile(path, `${process.pid}:other\n`);

    expect(await acquireAppLock(47_800, directory)).toBeNull();
  });

  test('release does not remove a lock replaced by another owner', async () => {
    const directory = await lockDirectory();
    const path = join(directory, '47800.lock');

    const lock = await acquireAppLock(47_800, directory);

    await writeFile(path, '12345:replacement\n');

    await lock?.release();
    expect(await readFile(path, 'utf8')).toBe('12345:replacement\n');
  });

  test('release can be called again and leaves a later owner alone', async () => {
    const directory = await lockDirectory();
    const path = join(directory, '47800.lock');
    const first = await acquireAppLock(47_800, directory);

    await first?.release();

    const second = await acquireAppLock(47_800, directory);

    expect(second).not.toBeNull();

    await first?.release();
    expect(existsSync(path)).toBe(true);

    await second?.release();
    expect(existsSync(path)).toBe(false);
  });

  test('release does not fail when the lock is already gone', async () => {
    const directory = await lockDirectory();
    const lock = await acquireAppLock(47_800, directory);

    await rm(join(directory, '47800.lock'));

    await expect(lock?.release()).resolves.toBeUndefined();
  });

  test('keeps a lock per port', async () => {
    const directory = await lockDirectory();
    const first = await acquireAppLock(47_800, directory);
    const second = await acquireAppLock(47_801, directory);

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    await first?.release();
    await second?.release();
  });

  test('reclaims a lock that names no owner', async () => {
    const directory = await lockDirectory();
    const path = join(directory, '47800.lock');

    await writeFile(path, 'not a pid\n');

    const lock = await acquireAppLock(47_800, directory);

    expect(lock).not.toBeNull();
    await lock?.release();
  });

  test('does not take a lock whose owner it may not signal', async () => {
    const directory = await lockDirectory();

    // launchd: alive, but owned by root, so signalling it fails with EPERM rather than ESRCH.
    await writeFile(join(directory, '47800.lock'), '1:launchd\n');

    expect(await acquireAppLock(47_800, directory)).toBeNull();
  });

  test('gives up on a lock it can neither read nor remove', async () => {
    const directory = await lockDirectory();

    await mkdir(join(directory, '47800.lock'));

    expect(await acquireAppLock(47_800, directory)).toBeNull();
  });

  test('returns null when the lock directory cannot be made', async () => {
    const directory = await lockDirectory();
    const file = join(directory, 'file');

    await writeFile(file, '');

    expect(await acquireAppLock(47_800, join(file, 'locks'))).toBeNull();
  });

  test('returns null when the lock file cannot be made', async () => {
    const directory = await lockDirectory();

    await chmod(directory, 0o500);

    try {
      expect(await acquireAppLock(47_800, directory)).toBeNull();
    } finally {
      await chmod(directory, 0o700);
    }
  });

  test('a process that exits without releasing removes its own lock, not a replacement', async () => {
    const directory = await lockDirectory();
    const path = join(directory, '47800.lock');
    const script = (replace: boolean) =>
      `const { acquireAppLock } = await import(${JSON.stringify(join(import.meta.dir, 'lock.ts'))});` +
      `const lock = await acquireAppLock(47800, ${JSON.stringify(directory)});` +
      `if (!lock) process.exit(2);` +
      (replace
        ? `require('node:fs').writeFileSync(${JSON.stringify(path)}, '12345:replacement\\n');`
        : '') +
      'process.exit(0);';
    const run = (replace: boolean) =>
      Bun.spawnSync(['bun', '-e', script(replace)], {
        env: { ...process.env, FIGKIT_LOG: '0' },
        stdout: 'ignore',
        stderr: 'pipe',
      });

    expect(run(false).exitCode).toBe(0);
    expect(existsSync(path)).toBe(false);

    expect(run(true).exitCode).toBe(0);
    expect(await readFile(path, 'utf8')).toBe('12345:replacement\n');
  });
});
