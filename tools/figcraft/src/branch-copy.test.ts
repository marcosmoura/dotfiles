import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { entryBytes, findEntry, readArchive, writeArchive, type NewEntry } from './archive';
import {
  branchTarget,
  buildContainer,
  copyRange,
  prepareCopy,
  requireBranchCli,
  stubPath,
  writeCopyFromContainer,
  type BranchTarget,
} from './branch-copy';
import { claimClient } from './clients';
import { firstIdOf, parseDocument, readNextId } from './document';
import type { Project } from './project';
import { testConfig } from './testing';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

let directory = '';
let count = 0;

beforeAll(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'figkit-branch-copy-')));
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** A fresh directory for one test. */
async function scratch(): Promise<string> {
  count += 1;

  const path = join(directory, `case-${count}`);

  await mkdir(path, { recursive: true });

  return path;
}

function documentJson(next: number, images: string[] = []): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      next_id: next,
      nodes: { '1': { type: 'FRAME', name: 'Card' } },
      imageIndex: images.map((hash) => ({ hash })),
    }),
  );
}

/** A design file with a document, the images it lists, one it does not, and a thumbnail. */
async function designFile(path: string, next: number, images: string[] = []): Promise<string> {
  await writeArchive(path, [
    { name: 'document.json', data: documentJson(next, images), method: 'deflate' },
    ...images.map((hash): NewEntry => ({
      name: `images/${hash}.png`,
      data: PNG,
      method: 'stored',
    })),
    { name: 'images/unlisted', data: PNG, method: 'stored' },
    { name: 'thumbnail.png', data: PNG, method: 'stored' },
  ]);

  return path;
}

/** An executable shell script that stands in for figcraft-cli. */
async function fakeBin(dir: string, body: string): Promise<string> {
  const path = join(dir, 'figcraft-cli');

  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);

  return path;
}

function target(commonDir: string, branch: string | null = 'feat/x'): BranchTarget {
  return { branch, commonDir, mainFile: null };
}

describe('branchTarget', () => {
  const project: Project = {
    root: '/repo',
    file: '/repo/design/test.figcraft',
    writeBlocked: null,
    copy: 'branch',
    branch: 'feat/x',
    mainBranch: 'main',
    commonDir: '/repo/.git',
    mainFile: '/main/design/test.figcraft',
  };

  test('describes a branch copy', () => {
    expect(branchTarget(project)).toEqual({
      branch: 'feat/x',
      commonDir: '/repo/.git',
      mainFile: '/main/design/test.figcraft',
    });
  });

  test('is null for the main copy and for a file without Git', () => {
    expect(branchTarget({ ...project, copy: 'main' })).toBeNull();
    expect(branchTarget({ ...project, commonDir: null })).toBeNull();
  });
});

describe('requireBranchCli', () => {
  test('refuses a binary that reports no version', async () => {
    const bin = join(await scratch(), 'missing-cli');

    expect(() => requireBranchCli(testConfig({ figcraftBin: bin }))).toThrow(
      `writing a branch copy needs figcraft-cli 0.17.0 or newer; found (no version) at ${bin}`,
    );
  });

  test('refuses a version older than branch tabs', async () => {
    const bin = await fakeBin(await scratch(), 'echo "figcraft-cli 0.16.4"');

    expect(() => requireBranchCli(testConfig({ figcraftBin: bin }))).toThrow(
      'needs figcraft-cli 0.17.0 or newer; found 0.16.4',
    );
  });

  test('accepts a recent version and asks it only once', async () => {
    const dir = await scratch();
    const bin = await fakeBin(dir, 'echo "figcraft-cli 0.17.0"');

    requireBranchCli(testConfig({ figcraftBin: bin }));
    await rm(bin);
    expect(() => requireBranchCli(testConfig({ figcraftBin: bin }))).not.toThrow();
  });
});

describe('copyRange and prepareCopy', () => {
  test('a plain counter has no range until the copy is prepared', async () => {
    const dir = await scratch();
    const file = await designFile(join(dir, 'copy.figcraft'), 42, ['abc']);

    expect(await copyRange(target(dir), file)).toEqual({ client: null, prepared: false });
    expect(await prepareCopy(target(dir), file)).toEqual({ client: 1024, prepared: true });
    expect(await copyRange(target(dir), file)).toEqual({ client: 1024, prepared: true });

    const archive = await readArchive(file);

    expect(readNextId(entryBytes(archive, 'document.json'))).toBe(firstIdOf(1024));
    // Only the counter changes: every other entry is kept as it was.
    expect(archive.entries.map((entry) => entry.name)).toEqual([
      'document.json',
      'images/abc.png',
      'images/unlisted',
      'thumbnail.png',
    ]);
    expect(entryBytes(archive, 'thumbnail.png')).toEqual(PNG);
  });

  test('preparing a prepared copy changes nothing', async () => {
    const dir = await scratch();
    const file = await designFile(join(dir, 'copy.figcraft'), 1);

    await prepareCopy(target(dir), file);

    const before = await readFile(file);

    expect(await prepareCopy(target(dir), file)).toEqual({ client: 1024, prepared: true });
    expect(await readFile(file)).toEqual(before);
  });

  test("a range another branch owns is not this branch's: preparing claims a new one", async () => {
    const dir = await scratch();
    const other = await claimClient({ commonDir: dir, mainDesignFile: null }, 'feat/other');
    const file = await designFile(join(dir, 'copy.figcraft'), firstIdOf(other) + 5);

    expect(await copyRange(target(dir), file)).toEqual({ client: other, prepared: false });
    expect(await prepareCopy(target(dir), file)).toEqual({ client: other + 1, prepared: true });
    expect(readNextId(entryBytes(await readArchive(file), 'document.json'))).toBe(
      firstIdOf(other + 1),
    );
  });

  test('a detached HEAD owns no range and cannot claim one', async () => {
    const dir = await scratch();
    const claimed = await claimClient({ commonDir: dir, mainDesignFile: null }, 'feat/x');
    const ranged = await designFile(join(dir, 'ranged.figcraft'), firstIdOf(claimed));
    const plain = await designFile(join(dir, 'plain.figcraft'), 3);

    expect(await copyRange(target(dir, null), ranged)).toEqual({
      client: claimed,
      prepared: false,
    });
    await expect(prepareCopy(target(dir, null), plain)).rejects.toThrow(
      'the checkout is not on a branch (detached HEAD)',
    );
  });
});

describe('stubPath', () => {
  test('makes the empty document once per binary', async () => {
    const dir = await scratch();
    const calls = join(dir, 'calls');
    // Called as: figcraft-cli run --out <path> <script>.
    const bin = await fakeBin(dir, `echo call >> "${calls}"\nprintf stub > "$3"`);
    const config = testConfig({ figcraftBin: bin, tempDir: join(dir, 'tmp') });

    const path = await stubPath(config);

    expect(path).toStartWith(join(dir, 'tmp', 'stub-'));
    expect(await readFile(path, 'utf8')).toBe('stub');
    expect(await stubPath(config)).toBe(path);
    expect((await readFile(calls, 'utf8')).trim().split('\n')).toHaveLength(1);
  });

  test('reports a binary that fails and leaves no files behind', async () => {
    const dir = await scratch();
    const tempDir = join(dir, 'tmp');
    const bin = await fakeBin(dir, 'echo "no such command" >&2\nexit 3');

    await expect(stubPath(testConfig({ figcraftBin: bin, tempDir }))).rejects.toThrow(
      'could not make an empty document with figcraft-cli: no such command',
    );
    expect(await Array.fromAsync(new Bun.Glob('*').scan(tempDir))).toEqual([]);
  });

  test('reports a binary that does not exist', async () => {
    const dir = await scratch();
    const bin = join(dir, 'missing-figcraft-cli');

    await expect(
      stubPath(testConfig({ figcraftBin: bin, tempDir: join(dir, 'tmp') })),
    ).rejects.toThrow('could not make an empty document with figcraft-cli: ');
  });

  test('reports a binary that succeeds without writing the document', async () => {
    const dir = await scratch();
    const bin = await fakeBin(dir, 'exit 0');

    await expect(
      stubPath(testConfig({ figcraftBin: bin, tempDir: join(dir, 'tmp') })),
    ).rejects.toThrow('could not make an empty document with figcraft-cli');
  });

  test('still keys a stub for a binary that does not exist', async () => {
    const dir = await scratch();
    const tempDir = join(dir, 'tmp');

    await mkdir(tempDir);
    await writeFile(join(tempDir, 'stub-unknown.figcraft'), 'kept');

    expect(await stubPath(testConfig({ figcraftBin: join(dir, 'missing'), tempDir }))).toBe(
      join(tempDir, 'stub-unknown.figcraft'),
    );
  });
});

describe('buildContainer and writeCopyFromContainer', () => {
  /** A binary whose "empty document" is `stub`, copied to the --out path. */
  async function setup(stubEntries: NewEntry[]) {
    const dir = await scratch();
    const stub = join(dir, 'stub-source.figcraft');

    await writeArchive(stub, stubEntries);

    const bin = await fakeBin(dir, `cp "${stub}" "$3"`);

    return { dir, config: testConfig({ figcraftBin: bin, tempDir: join(dir, 'tmp') }) };
  }

  const STUB_DOCUMENT: NewEntry = {
    name: 'document.json',
    data: new TextEncoder().encode('{"next_id":1,"nodes":{}}'),
    method: 'deflate',
  };

  test("holds the copy as the stub's one branch, in the copy's range", async () => {
    const { dir, config } = await setup([STUB_DOCUMENT]);
    const file = await designFile(join(dir, 'copy.figcraft'), 9, ['abc']);
    const container = await buildContainer(config, target(dir), file);
    const archive = await readArchive(container.path);
    const index = JSON.parse(new TextDecoder().decode(entryBytes(archive, 'branches/index.json')));

    expect(container.client).toBe(1024);
    expect(container.path).toStartWith(join(dir, 'tmp', 'container-'));
    expect(archive.entries.map((entry) => entry.name)).toEqual([
      'document.json',
      'branches/index.json',
      `branches/${container.id}/base.json`,
      `branches/${container.id}/head.json`,
      'images/abc.png',
      'images/unlisted',
    ]);
    expect(index.branches).toHaveLength(1);
    expect(index.branches[0]).toMatchObject({
      id: container.id,
      client: 1024,
      name: 'feat/x',
      state: 'active',
      baseImages: [],
      headImages: ['abc'],
    });
    expect(entryBytes(archive, `branches/${container.id}/base.json`)).toEqual(
      entryBytes(archive, 'document.json'),
    );

    const head = entryBytes(archive, `branches/${container.id}/head.json`);

    expect(readNextId(head)).toBe(firstIdOf(1024));
    expect(parseDocument(head).nodes).toEqual({ '1': { type: 'FRAME', name: 'Card' } });
  });

  test('keeps the counter of a copy already in its range', async () => {
    const { dir, config } = await setup([STUB_DOCUMENT]);
    const file = await designFile(join(dir, 'copy.figcraft'), 9);

    await prepareCopy(target(dir), file);

    const counter = firstIdOf(1024) + 7;

    await designFile(file, counter);

    const container = await buildContainer(config, target(dir), file);
    const head = entryBytes(
      await readArchive(container.path),
      `branches/${container.id}/head.json`,
    );

    expect(readNextId(head)).toBe(counter);
    expect(head).toEqual(documentJson(counter));
  });

  test('gives every container its own id', async () => {
    const { dir, config } = await setup([STUB_DOCUMENT]);
    const file = await designFile(join(dir, 'copy.figcraft'), 9);
    const first = await buildContainer(config, target(dir), file);
    const second = await buildContainer(config, target(dir), file);

    expect(first.id).not.toBe(second.id);
    expect(first.path).not.toBe(second.path);
  });

  test('refuses a detached HEAD, a missing copy and a stub without a document', async () => {
    const { dir, config } = await setup([{ name: 'other.json', data: PNG, method: 'stored' }]);
    const file = await designFile(join(dir, 'copy.figcraft'), 9);

    await expect(buildContainer(config, target(dir, null), file)).rejects.toThrow(
      'the checkout is not on a branch (detached HEAD)',
    );
    await expect(
      buildContainer(config, target(dir), join(dir, 'missing.figcraft')),
    ).rejects.toThrow(`design file not found: ${join(dir, 'missing.figcraft')}`);
    await expect(buildContainer(config, target(dir), file)).rejects.toThrow(
      'the empty document figcraft-cli made has no document.json',
    );
  });

  test('writes the copy back with the images the tab lists and the old thumbnail', async () => {
    const { dir, config } = await setup([STUB_DOCUMENT]);
    const file = await designFile(join(dir, 'copy.figcraft'), 9, ['abc']);
    const container = await buildContainer(config, target(dir), file);

    await writeCopyFromContainer(container, file);

    const archive = await readArchive(file);

    expect(archive.entries.map((entry) => entry.name)).toEqual([
      'document.json',
      'images/abc.png',
      'thumbnail.png',
    ]);
    expect(readNextId(entryBytes(archive, 'document.json'))).toBe(firstIdOf(1024));
    expect(findEntry(archive, 'branches/index.json')).toBeNull();
  });

  test('writes a new copy without a thumbnail', async () => {
    const { dir, config } = await setup([STUB_DOCUMENT]);
    const file = await designFile(join(dir, 'copy.figcraft'), 9);
    const container = await buildContainer(config, target(dir), file);
    const fresh = join(dir, 'fresh.figcraft');

    await writeCopyFromContainer(container, fresh);

    expect((await readArchive(fresh)).entries.map((entry) => entry.name)).toEqual([
      'document.json',
    ]);
  });

  test('refuses a container without the branch or an image it lists', async () => {
    const { dir, config } = await setup([STUB_DOCUMENT]);
    const file = await designFile(join(dir, 'copy.figcraft'), 9, ['abc']);
    const container = await buildContainer(config, target(dir), file);

    await expect(writeCopyFromContainer({ ...container, id: 'nope' }, file)).rejects.toThrow(
      'the saved container has no branch nope',
    );

    const saved = await readArchive(container.path);

    await writeArchive(
      container.path,
      saved.entries
        .filter((entry) => !entry.name.startsWith('images/'))
        .map((entry) => ({ entry })),
    );
    await expect(writeCopyFromContainer(container, file)).rejects.toThrow(
      'the saved container has no entry for image abc',
    );
  });
});
