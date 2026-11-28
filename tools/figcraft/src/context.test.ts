import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createContext } from './context';
import { gitIn } from './testing';

const DESIGN = join('design', 'test.figcraft');
const FAKE_BIN = '/nonexistent/figcraft-cli';

let directory = '';
let repoCount = 0;
let saved: { bin: string | undefined; file: string | undefined };

beforeAll(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'figkit-context-')));
  // FIGCRAFT_BIN is used as given, so no figcraft-cli runs; FIGKIT_FILE would bypass the project.
  saved = { bin: process.env.FIGCRAFT_BIN, file: process.env.FIGKIT_FILE };
  process.env.FIGCRAFT_BIN = FAKE_BIN;
  delete process.env.FIGKIT_FILE;
});

afterAll(async () => {
  for (const [key, value] of [
    ['FIGCRAFT_BIN', saved.bin],
    ['FIGKIT_FILE', saved.file],
  ] as const) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  await rm(directory, { recursive: true, force: true });
});

/** A repository with a project file but no design file, on `branch`. */
async function makeRepo(branch = 'main'): Promise<string> {
  repoCount += 1;

  const repo = join(directory, `repo-${repoCount}`);

  gitIn(directory, 'init', '-q', '-b', 'main', repo);
  await Bun.write(join(repo, '.figkit.json'), JSON.stringify({ file: DESIGN }));

  if (branch !== 'main') {
    gitIn(repo, 'checkout', '-q', '-b', branch);
  }

  return repo;
}

describe('createContext', () => {
  test("headless on the main copy: the project's file, the configured binary and no branch", async () => {
    const repo = await makeRepo();
    const ctx = await createContext({ live: false, cwd: repo });

    expect(ctx.config.figcraftBin).toBe(FAKE_BIN);
    expect(ctx.project).toMatchObject({ root: repo, file: join(repo, DESIGN), copy: 'main' });
    expect(ctx.engine.mode).toBe('headless');

    // The catalog reads through the engine, which reports the missing file without running anything.
    await expect(ctx.catalog.get()).rejects.toThrow(`design file not found: ${join(repo, DESIGN)}`);
    await ctx.engine.close();
  });

  test('a session on a branch copy starts nothing until it is used', async () => {
    const repo = await makeRepo('feat/x');
    const ctx = await createContext({ live: false, session: true, cwd: repo });

    expect(ctx.project).toMatchObject({ copy: 'branch', branch: 'feat/x' });
    expect(ctx.engine.mode).toBe('headless');
    await ctx.engine.close();
  });

  test('refuses live mode on a branch copy', async () => {
    const repo = await makeRepo('feat/x');

    await expect(createContext({ live: true, cwd: repo })).rejects.toThrow(
      `live mode works on the main copy only; ${join(repo, DESIGN)} is a branch copy`,
    );
  });

  test('fails outside a project', async () => {
    await expect(createContext({ live: false, cwd: directory })).rejects.toThrow(
      'not inside a git checkout',
    );
  });
});
