import { describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { start } from './cli';
import { CLI, command, memoryDir } from './config';
import { isRunning, lockOwner, takeLock } from './lock';
import { digestDir, finish, isPending, workDir } from './memory';
import { pendingRepo, useSandbox } from './testing';

const box = useSandbox();

function cli(...args: string[]): { code: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env: process.env,
    stdin: 'ignore',
  });

  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

describe('start', () => {
  test('prepares and prints the paths and the finish command', () => {
    const memory = memoryDir(box.cwd);
    const out = start(box.cwd);

    expect(out).toContain(
      `MEMORY_DIR=${memory}\nWORK=${workDir(memory)}\nSESSIONS=${digestDir(memory)}\n`,
    );
    expect(out).toEndWith(command('finish', memory));
    expect(isPending(memory)).toBe(true);
  });

  test('holds the lock until finish', () => {
    const memory = memoryDir(box.cwd);

    start(box.cwd);
    expect(isRunning(memory)).toBe(true);
    expect(lockOwner(memory)).toBeNull();
    finish(memory);
    expect(isRunning(memory)).toBe(false);
  });

  test('shows the pending dream instead of starting another', () => {
    pendingRepo(memoryDir(box.cwd));
    expect(start(box.cwd)).toStartWith('A dream is already pending.');
  });

  test('refuses while a run holds the lock', () => {
    takeLock(memoryDir(box.cwd), process.pid);
    expect(start(box.cwd)).toContain('Another dream is running');
  });

  test('releases the lock when preparing fails', () => {
    const file = join(box.root, 'not-a-folder');

    writeFileSync(file, '');
    process.env.DREAM_MEMORY_DIR = file;
    expect(() => start(box.cwd)).toThrow();
    expect(isRunning(file)).toBe(false);
  });
});

describe('main', () => {
  test('where prints the memory folder', () => {
    expect(cli('where', '/a/b').stdout).toBe(`${memoryDir('/a/b')}\n`);
  });

  test('a known failure is one line on stderr and exit 1', () => {
    const memory = memoryDir(box.cwd);

    expect(cli('apply', memory, 'all')).toEqual({
      code: 1,
      stdout: '',
      stderr: `dream: No dream is pending in ${memory}.\n`,
    });
  });

  test('status of a pending dream', () => {
    const memory = pendingRepo(memoryDir(box.cwd));

    expect(cli('status', memory).stdout).toStartWith('Dream of ');
  });

  test('prints the usage without a command or with --help, and fails on a bad one', () => {
    for (const args of [[], ['--help']]) {
      expect(cli(...args)).toMatchObject({
        code: 0,
        stdout: expect.stringContaining('dream apply'),
      });
    }
    expect(cli('bogus').code).toBe(1);
    expect(cli('apply').code).toBe(1);
  });
});
