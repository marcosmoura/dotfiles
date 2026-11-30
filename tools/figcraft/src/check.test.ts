import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeArchive } from './archive';
import { check, mergeInProgress, rebaseReason, RECEIPT_NAME } from './check';
import { firstIdOf, type FigDocument } from './document';
import { gitIn } from './testing';

const DESIGN = join('design', 'test.figcraft');
const CLIENT = 1024;
/** The first ids of the branch range. */
const R = firstIdOf(CLIENT);
const REPLAY_MESSAGE =
  `a design commit cannot be cherry-picked or reverted onto another version of ${DESIGN}: Git ` +
  'cannot merge that file. Abort it and make the change again with a designer';
const PICK_MESSAGE =
  `${DESIGN} was in a conflict that figkit did not merge, and the staged copy is one side of it. ` +
  'Abort it (git reset --merge) and make the change again with a designer';
const ENV: NodeJS.ProcessEnv = {};

let directory = '';
let repoCount = 0;

beforeAll(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'figkit-check-')));
});

afterAll(async () => {
  await rm(directory, { recursive: true, force: true });
});

type Design = Partial<Omit<FigDocument, 'next_id'>> & { next?: number };

const MAIN_NODES = { '1': { type: 'FRAME', name: 'Card' } };

/** Writes a design file whose `document.json` holds only what the check reads. */
async function writeDesign(file: string, design: Design = {}): Promise<void> {
  const { next = 100, nodes = MAIN_NODES, ...rest } = design;
  const document = JSON.stringify({ next_id: next, nodes, ...rest });

  await mkdir(join(file, '..'), { recursive: true });
  await writeArchive(file, [
    { name: 'document.json', data: new TextEncoder().encode(document), method: 'stored' },
  ]);
}

function commit(repo: string, message: string): string {
  gitIn(repo, 'add', '-A');
  gitIn(repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', message);

  return gitIn(repo, 'rev-parse', 'HEAD');
}

type Repo = { root: string; file: string; gitDir: string; base: string };

/** A repository on `main` with a design file holding one plain layer, committed. */
async function makeRepo(project: Record<string, unknown> = {}): Promise<Repo> {
  repoCount += 1;

  const root = join(directory, `repo-${repoCount}`);
  const file = join(root, DESIGN);

  gitIn(directory, 'init', '-q', '-b', 'main', root);
  await Bun.write(join(root, '.figkit.json'), JSON.stringify({ file: DESIGN, ...project }));
  await Bun.write(join(root, '.gitattributes'), '*.figcraft binary\n');
  await writeDesign(file);

  const base = commit(root, 'init');

  return { root, file, gitDir: join(root, '.git'), base };
}

const BRANCH_NODES: FigDocument['nodes'] = {
  ...MAIN_NODES,
  [String(R)]: { type: 'TEXT', name: 'Title' },
};
const branchDesign: Design = { next: R + 10, nodes: BRANCH_NODES };

describe('check on the main copy', () => {
  test('reports a directory that is not a project', async () => {
    const result = await check(directory, ENV);

    expect(result.ok).toBe(false);
    expect(result.reasons[0]).toContain('not inside a git checkout');
  });

  test('reports a design file it cannot read', async () => {
    const repo = await makeRepo();

    await rm(repo.file);

    const result = await check(repo.root, ENV);

    expect(result.ok).toBe(false);
    expect(result.reasons[0]).toStartWith(`cannot read ${repo.file}: `);
  });

  test('passes a plain counter and ignores FIGKIT_FILE', async () => {
    const repo = await makeRepo();

    expect(await check(repo.root, { FIGKIT_FILE: join(directory, 'nope.figcraft') })).toEqual({
      ok: true,
      reasons: [],
    });
  });

  test("refuses a branch's counter", async () => {
    const repo = await makeRepo();

    await writeDesign(repo.file, { next: R + 3 });

    expect(await check(repo.root, ENV)).toEqual({
      ok: false,
      reasons: [
        'the main copy still has a branch\'s counter: run "figkit merge <branch>" before ' +
          'committing this merge',
      ],
    });
  });

  test('refuses a staged copy that is not the file in the working tree', async () => {
    const repo = await makeRepo();

    await writeDesign(repo.file, { nodes: { ...MAIN_NODES, '2': { name: 'Staged' } } });
    gitIn(repo.root, 'add', DESIGN);
    await writeDesign(repo.file, { nodes: { ...MAIN_NODES, '3': { name: 'Working' } } });

    expect(await check(repo.root, ENV)).toEqual({
      ok: false,
      reasons: [
        `the staged ${DESIGN} is not the file in the working tree: run "git add ${DESIGN}"`,
      ],
    });
  });

  test('accepts an unstaged change while the index still holds the committed copy', async () => {
    const repo = await makeRepo();

    await writeDesign(repo.file, { nodes: { ...MAIN_NODES, '2': { name: 'Unstaged' } } });

    expect((await check(repo.root, ENV)).ok).toBe(true);
  });
});

describe('check on a branch copy', () => {
  async function branchRepo(): Promise<Repo> {
    const repo = await makeRepo();

    gitIn(repo.root, 'checkout', '-q', '-b', 'feat/x');

    return repo;
  }

  test('passes a copy Git has not changed since the merge base', async () => {
    const repo = await branchRepo();

    expect(await check(repo.root, ENV)).toEqual({ ok: true, reasons: [] });
  });

  test('passes new layers, collections, modes, variables and styles in its range', async () => {
    const repo = await makeRepo();
    const theme = {
      id: 'VariableCollectionId:1',
      name: 'Theme',
      modes: [{ id: 'VariableCollectionId:1/mode2' }],
    };

    await writeDesign(repo.file, { variables: { collections: [theme] } });
    commit(repo.root, 'theme');
    gitIn(repo.root, 'checkout', '-q', '-b', 'feat/x');
    await writeDesign(repo.file, {
      ...branchDesign,
      variables: {
        collections: [
          // A collection from main with a mode added on the branch keeps its plain number.
          { ...theme, modes: [...theme.modes, { id: `VariableCollectionId:1/mode${R}` }] },
          { id: `VariableCollectionId:${R + 1}`, name: 'Space', modes: [] },
        ],
        variables: [{ id: `VariableID:${R + 2}`, name: 'gap' }],
      },
      styles: [{ id: `S:${R + 3}`, name: 'Body' }],
    });
    commit(repo.root, 'design');

    expect(await check(repo.root, ENV)).toEqual({ ok: true, reasons: [] });
  });

  test('lists every new id that is not in a range, and a plain counter', async () => {
    const repo = await branchRepo();

    await writeDesign(repo.file, {
      next: 50,
      nodes: { ...MAIN_NODES, '7': { type: 'FRAME', name: 'Extra' }, '8': {} },
      variables: {
        collections: [
          {
            id: 'VariableCollectionId:9',
            name: 'Theme',
            modes: [{ id: 'VariableCollectionId:9/mode10', name: 'Dark' }],
          },
        ],
        variables: [{ id: 'VariableID:11', name: 'gap' }],
      },
      styles: [{ id: 'S:12', name: 'Body' }],
    });

    const result = await check(repo.root, ENV);

    expect(result.ok).toBe(false);
    expect(result.reasons).toEqual([
      `6 new id(s) in ${DESIGN} are not in an id range:\n` +
        '  7 layer FRAME "Extra"\n' +
        '  8 layer ""\n' +
        '  VariableCollectionId:9 collection "Theme"\n' +
        '  VariableCollectionId:9/mode10 mode "Dark"\n' +
        '  VariableID:11 variable "gap"\n' +
        '  S:12 style "Body"\n' +
        'Prepare the copy before editing it by hand ("figkit use --prepare"), and make ' +
        'variables, collections, modes and styles through figkit or on main.',
      `the counter of ${DESIGN} is plain although the copy has new ids: prepare it with ` +
        '"figkit use --prepare" and make the new layers again',
    ]);
  });

  test('lists at most twenty ids', async () => {
    const repo = await branchRepo();
    const nodes: FigDocument['nodes'] = { ...MAIN_NODES };

    for (let id = 2; id <= 26; id += 1) {
      nodes[String(id)] = { type: 'RECTANGLE', name: `R${id}` };
    }

    await writeDesign(repo.file, { next: R + 1, nodes });

    const [reason] = (await check(repo.root, ENV)).reasons;

    expect(reason).toStartWith(`25 new id(s) in ${DESIGN}`);
    expect(reason).toContain('  21 layer RECTANGLE "R21"\n  … and 5 more\n');
    expect(reason).not.toContain('"R22"');
  });

  test('flags a plain counter even when every new id is in a range', async () => {
    const repo = await branchRepo();

    await writeDesign(repo.file, { ...branchDesign, next: 40 });

    expect((await check(repo.root, ENV)).reasons).toEqual([
      `the counter of ${DESIGN} is plain although the copy has new ids: prepare it with ` +
        '"figkit use --prepare" and make the new layers again',
    ]);
  });

  test('treats every id as new when the merge base has no design file', async () => {
    const repo = await makeRepo();

    gitIn(repo.root, 'rm', '-q', DESIGN);
    commit(repo.root, 'no design yet');
    gitIn(repo.root, 'checkout', '-q', '-b', 'feat/x');
    await writeDesign(repo.file, {
      next: R + 1,
      nodes: { [String(R)]: { type: 'FRAME', name: 'New' } },
    });
    expect(await check(repo.root, ENV)).toEqual({ ok: true, reasons: [] });

    await writeDesign(repo.file, branchDesign);
    expect((await check(repo.root, ENV)).reasons[0]).toContain('  1 layer FRAME "Card"');
  });

  test('reports a branch with no merge base with the main branch', async () => {
    const repo = await makeRepo({ branch: 'trunk' });

    expect(await check(repo.root, ENV)).toEqual({
      ok: false,
      reasons: ['no merge base between HEAD and trunk'],
    });
  });
});

describe('check during a merge', () => {
  /** `main` and `feat/x` both changed the design file since `base`; HEAD is `head`. */
  async function divergedRepo(
    head: 'main' | 'feat/x',
  ): Promise<Repo & { main: string; branch: string }> {
    const repo = await makeRepo();

    gitIn(repo.root, 'checkout', '-q', '-b', 'feat/x');
    await writeDesign(repo.file, branchDesign);

    const branch = commit(repo.root, 'branch design');

    gitIn(repo.root, 'checkout', '-q', 'main');
    await writeDesign(repo.file, {
      nodes: { ...MAIN_NODES, '2': { type: 'FRAME', name: 'Main' } },
    });

    const main = commit(repo.root, 'main design');

    gitIn(repo.root, 'checkout', '-q', head);

    return { ...repo, main, branch };
  }

  test('refuses a merge into a branch that figkit did not merge', async () => {
    const repo = await divergedRepo('feat/x');

    await writeFile(join(repo.gitDir, 'MERGE_HEAD'), `${repo.main}\n`);

    expect(await check(repo.root, ENV)).toEqual({
      ok: false,
      reasons: [
        `both sides changed ${DESIGN}: run "figkit merge main" and stage the file it writes before ` +
          'committing this merge',
      ],
    });
  });

  test("passes the file figkit merge wrote, knowing the other side's ids", async () => {
    const repo = await divergedRepo('feat/x');

    // The merged copy keeps main's plain layer 2, which is no new id for this branch.
    await writeDesign(repo.file, {
      ...branchDesign,
      nodes: { ...BRANCH_NODES, '2': { type: 'FRAME', name: 'Main' } },
    });
    gitIn(repo.root, 'add', DESIGN);

    const blob = gitIn(repo.root, 'hash-object', '--', repo.file);

    await writeFile(join(repo.gitDir, 'MERGE_HEAD'), `${repo.main}\n`);
    await writeFile(join(repo.gitDir, RECEIPT_NAME), JSON.stringify({ theirs: repo.main, blob }));

    expect(await check(repo.root, ENV)).toEqual({ ok: true, reasons: [] });
  });

  test('refuses a receipt for another file', async () => {
    const repo = await divergedRepo('feat/x');

    await writeFile(join(repo.gitDir, 'MERGE_HEAD'), `${repo.main}\n`);
    await writeFile(
      join(repo.gitDir, RECEIPT_NAME),
      JSON.stringify({ theirs: repo.main, blob: '0'.repeat(40) }),
    );

    expect((await check(repo.root, ENV)).ok).toBe(false);
  });

  test("refuses a staged copy that is not the working file, even when it is HEAD's", async () => {
    const repo = await divergedRepo('feat/x');

    await writeFile(join(repo.gitDir, 'MERGE_HEAD'), `${repo.main}\n`);
    await writeDesign(repo.file, { ...branchDesign, next: R + 20 });

    expect((await check(repo.root, ENV)).reasons).toEqual([
      `the staged ${DESIGN} is not the file in the working tree: run "git add ${DESIGN}"`,
    ]);
  });

  test('on the main copy, names the commit of a squash merge and checks the counter too', async () => {
    const repo = await divergedRepo('main');

    await writeFile(
      join(repo.gitDir, 'SQUASH_MSG'),
      `Squashed commit of the following:\n\ncommit ${repo.branch}\nAuthor: someone\n`,
    );
    await writeDesign(repo.file, { ...branchDesign, nodes: { ...BRANCH_NODES, '2': {} } });
    gitIn(repo.root, 'add', DESIGN);

    expect((await check(repo.root, ENV)).reasons).toEqual([
      'the main copy still has a branch\'s counter: run "figkit merge <branch>" before ' +
        'committing this merge',
      `both sides changed ${DESIGN}: run "figkit merge ${repo.branch.slice(0, 7)}" and stage ` +
        'the file it writes before committing this merge',
    ]);
  });

  test('passes a merge where only one side changed the file', async () => {
    const repo = await makeRepo();

    gitIn(repo.root, 'checkout', '-q', '-b', 'feat/x');
    await writeDesign(repo.file, branchDesign);

    const branch = commit(repo.root, 'branch design');

    gitIn(repo.root, 'checkout', '-q', 'main');
    await writeFile(join(repo.root, 'notes.txt'), 'main moved on\n');
    commit(repo.root, 'notes');
    await writeFile(join(repo.gitDir, 'MERGE_HEAD'), `${branch}\n`);

    expect((await check(repo.root, ENV)).ok).toBe(true);
  });
});

describe('check of a replayed commit', () => {
  /** `side` changed the design file from `base`; `main` changed it differently. */
  async function replayRepo(): Promise<Repo & { side: string; main: string }> {
    const repo = await makeRepo();

    gitIn(repo.root, 'checkout', '-q', '-b', 'side');
    await writeDesign(repo.file, { nodes: { ...MAIN_NODES, '2': { name: 'Side' } } });

    const side = commit(repo.root, 'side design');

    gitIn(repo.root, 'checkout', '-q', 'main');
    await writeDesign(repo.file, { nodes: { ...MAIN_NODES, '3': { name: 'Main' } } });

    const main = commit(repo.root, 'main design');

    return { ...repo, side, main };
  }

  test('refuses a cherry-pick onto another version of the file', async () => {
    const repo = await replayRepo();

    await writeFile(join(repo.gitDir, 'CHERRY_PICK_HEAD'), `${repo.side}\n`);

    const result = await check(repo.root, ENV);

    expect(result.ok).toBe(false);
    expect(result.reasons[0]).toBe(REPLAY_MESSAGE);
  });

  test('passes a cherry-pick onto the version its change starts from', async () => {
    const repo = await replayRepo();

    gitIn(repo.root, 'checkout', '-q', '-b', 'from-base', repo.base);
    await writeFile(join(repo.gitDir, 'CHERRY_PICK_HEAD'), `${repo.side}\n`);

    expect(await check(repo.root, ENV)).toEqual({ ok: true, reasons: [] });
  });

  test('passes a cherry-pick of a commit that does not change the file', async () => {
    const repo = await replayRepo();

    gitIn(repo.root, 'checkout', '-q', 'side');
    await writeFile(join(repo.root, 'notes.txt'), 'notes\n');

    const notes = commit(repo.root, 'notes');

    gitIn(repo.root, 'checkout', '-q', 'main');
    await writeFile(join(repo.gitDir, 'CHERRY_PICK_HEAD'), `${notes}\n`);

    expect((await check(repo.root, ENV)).ok).toBe(true);
  });

  test('refuses a revert unless HEAD holds the version the commit made', async () => {
    const repo = await replayRepo();

    await writeFile(join(repo.gitDir, 'REVERT_HEAD'), `${repo.side}\n`);
    expect((await check(repo.root, ENV)).reasons[0]).toBe(REPLAY_MESSAGE);

    await rm(join(repo.gitDir, 'REVERT_HEAD'));
    gitIn(repo.root, 'checkout', '-q', 'side');
    await writeFile(join(repo.gitDir, 'REVERT_HEAD'), `${repo.side}\n`);
    expect((await check(repo.root, ENV)).reasons).not.toContain(REPLAY_MESSAGE);
  });

  test('ignores a replay of a commit that does not exist', async () => {
    const repo = await replayRepo();

    await writeFile(join(repo.gitDir, 'CHERRY_PICK_HEAD'), `${'0'.repeat(40)}\n`);

    expect((await check(repo.root, ENV)).ok).toBe(true);
  });

  test('refuses a cherry-pick -n that left the design file staged from a conflict', async () => {
    const repo = await replayRepo();
    const message = `side design\n\n# Conflicts:\n#\t${DESIGN}\n#\tother.txt\n`;

    await writeFile(join(repo.gitDir, 'MERGE_MSG'), message);
    await writeDesign(repo.file, { nodes: { ...MAIN_NODES, '2': { name: 'Side' } } });
    gitIn(repo.root, 'add', DESIGN);

    const result = await check(repo.root, ENV);

    expect(result.ok).toBe(false);
    expect(result.reasons[0]).toBe(PICK_MESSAGE);
  });

  test("passes a MERGE_MSG whose conflicts leave out the file, or keep HEAD's copy", async () => {
    const repo = await replayRepo();

    await writeFile(join(repo.gitDir, 'MERGE_MSG'), 'msg\n\n# Conflicts:\n#\tother.txt\n');
    expect((await check(repo.root, ENV)).ok).toBe(true);

    await writeFile(join(repo.gitDir, 'MERGE_MSG'), `msg\n\n# Conflicts:\n#\t${DESIGN}\n`);
    expect((await check(repo.root, ENV)).ok).toBe(true);
  });

  test('leaves a MERGE_MSG to the merge check while a merge is in progress', async () => {
    const repo = await replayRepo();

    await writeFile(join(repo.gitDir, 'MERGE_MSG'), `msg\n\n# Conflicts:\n#\t${DESIGN}\n`);
    await writeFile(join(repo.gitDir, 'MERGE_HEAD'), `${repo.side}\n`);
    await writeDesign(repo.file, { nodes: { ...MAIN_NODES, '2': { name: 'Side' } } });
    gitIn(repo.root, 'add', DESIGN);

    expect((await check(repo.root, ENV)).reasons).not.toContain(PICK_MESSAGE);
  });
});

describe('rebaseReason', () => {
  test('counts the design commits a rebase would replay', async () => {
    const repo = await makeRepo();

    gitIn(repo.root, 'checkout', '-q', '-b', 'feat/x');
    await writeDesign(repo.file, branchDesign);
    commit(repo.root, 'one');
    await writeDesign(repo.file, { ...branchDesign, next: R + 11 });
    commit(repo.root, 'two');
    await writeFile(join(repo.root, 'notes.txt'), 'notes\n');
    commit(repo.root, 'not a design commit');

    expect(rebaseReason(repo.root, 'main', 'HEAD', ENV)).toBe(
      `rebasing would replay 2 design commit(s). Git cannot merge ${DESIGN}, and a replay ` +
        'onto another version of it loses work. Merge instead: git merge main, then figkit merge main',
    );
    expect(rebaseReason(repo.root, 'main', 'feat/x', ENV)).toContain('replay 2 design commit(s)');
    expect(rebaseReason(repo.root, 'feat/x', 'main', ENV)).toBeNull();
  });

  test('allows a rebase of commits that leave the design file alone', async () => {
    const repo = await makeRepo();

    gitIn(repo.root, 'checkout', '-q', '-b', 'feat/x');
    await writeFile(join(repo.root, 'notes.txt'), 'notes\n');
    commit(repo.root, 'notes');

    expect(rebaseReason(repo.root, 'main', undefined, ENV)).toBeNull();
  });

  test('never blocks a rebase outside a project', () => {
    expect(rebaseReason(directory, 'main', 'HEAD', ENV)).toBeNull();
  });
});

describe('mergeInProgress', () => {
  test('reads MERGE_HEAD first, then the commit SQUASH_MSG names, else nothing', async () => {
    const gitDir = join(directory, 'git-dir');

    await mkdir(gitDir, { recursive: true });
    expect(mergeInProgress(gitDir)).toBeNull();

    await writeFile(join(gitDir, 'SQUASH_MSG'), 'Squashed commit\n\ncommit abcdef1234\n');
    expect(mergeInProgress(gitDir)).toBe('abcdef1234');

    await writeFile(join(gitDir, 'MERGE_HEAD'), '1234567\n89abcde\n');
    expect(mergeInProgress(gitDir)).toBe('1234567');
  });
});
