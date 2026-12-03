// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s114-m06: migrate decides by git's own answers. Each of the plan's 31 shapes gets its verdict, every refusal
// ABOUTME: puts the record back as it was, and the dry run predicts the seven shapes it can name and blocks no healthy one.
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { migrateProject } from '../../src/cli/migrate';
import { cutoverSeams } from '../../src/cli/migrate-store';
import { takeSnapshot } from '../../src/cli/migrate-snapshot';
import { compareSnapshots, REFUSAL_KINDS } from '../../src/cli/migrate-snapshot-compare';
import { LEGACY } from '../../src/intelligence/legacy-compat';
import { buildShape, git, SHAPE_NAMES, unlockShapes, type Shape } from '../helpers/migrate-shapes';

const OLD = LEGACY.recordDirectory;
const JOURNAL = '.rbook-migration.json';
const LOCK = '.rbook-migration.lock';

let tmp: string;
const seams = { ...cutoverSeams };
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-migrate-check-')));
});
afterEach(() => {
  Object.assign(cutoverSeams, seams);
  unlockShapes(tmp);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const CASELESS = (() => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-case-'));
  try {
    fs.writeFileSync(path.join(probe, 'case'), '');
    return fs.existsSync(path.join(probe, 'CASE'));
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
})();

type Expected =
  | { readonly verdict: 'moves'; readonly note?: RegExp }
  | {
      readonly verdict: 'refuses';
      readonly any?: readonly string[];
      readonly all?: readonly string[];
    }
  | { readonly verdict: 'refuses before the rename' };

const INPUT_OR_EXPOSED = { verdict: 'refuses', any: ['input', 'exposed'] } as const;
/** The plan's table, "Expected verdict for each shape" (s114-m06). */
const EXPECTED: Record<string, Expected> = {
  control: { verdict: 'moves' },
  W1: { verdict: 'moves' },
  W3: { verdict: 'moves' },
  W4: { verdict: 'moves' },
  W5: { verdict: 'moves' },
  W6: { verdict: 'moves' },
  W7: { verdict: 'moves' },
  lexical: { verdict: 'moves' },
  C14: { verdict: 'moves' },
  nested: { verdict: 'moves' },
  N1: INPUT_OR_EXPOSED,
  N1top: INPUT_OR_EXPOSED,
  N5: INPUT_OR_EXPOSED,
  N5ctl: INPUT_OR_EXPOSED,
  F1: INPUT_OR_EXPOSED,
  H1: { verdict: 'refuses', all: ['input', 'hidden'] },
  N2b: { verdict: 'refuses', all: ['identity'] },
  bareLink: { verdict: 'refuses', all: ['identity'] },
  gitfile: { verdict: 'refuses', all: ['identity'] },
  LWin: { verdict: 'refuses', all: ['worktree missing'] },
  twin: { verdict: 'moves' },
  linkedWT: { verdict: 'moves' },
  otherWT: { verdict: 'moves' },
  upper: { verdict: 'moves' },
  subm: { verdict: 'moves', note: /inner repositor/ },
  nestedSrc: { verdict: 'moves', note: /inner repositor/ },
  hooks: { verdict: 'moves', note: /core\.hookspath/i },
  gitdirEnv: { verdict: 'refuses', all: ['input', 'exposed'] },
  envcount: { verdict: 'refuses', all: ['input', 'exposed'] },
  stubfail: { verdict: 'refuses', all: ['git failed'] },
  sparse: { verdict: 'refuses before the rename' },
};

/** Untracked files git ignores and sees, read in the shape's own environment from its top level. */
function untracked(shape: Shape): { ignored: string[]; visible: string[] } {
  const list = (extra: string[]) =>
    git(shape.top, ['ls-files', '-z', '-o', ...extra, '--exclude-standard'], shape.env)
      .split('\0')
      .filter(Boolean);
  return { ignored: list(['-i']), visible: list([]) };
}
const inRecord = (file: string) => /^(cmos|rbook)\//i.test(file);
/** A path under the old folder as the move names it: the folder to rbook/, the store to its new name. */
const moved = (file: string) =>
  file
    .replace(new RegExp(`^${OLD}/`, 'i'), 'rbook/')
    .replace(`rbook/db/${LEGACY.databaseFile}`, 'rbook/db/rbook.sqlite');
const usesCallerPair = (shape: Shape) => Boolean(shape.env.GIT_DIR || shape.env.GIT_WORK_TREE);
const snapshotOf = (shape: Shape, folder: string) =>
  takeSnapshot({
    root: shape.top,
    env: shape.env,
    folder,
    ...(usesCallerPair(shape) ? { from: shape.cwd } : {}),
  });
const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file) : null);
const folderOf = (top: string) =>
  fs.readdirSync(top).find((name) => name.toLowerCase() === OLD) ?? OLD;

/** Runs the move with the shape's step during it; a shape without HOME keeps os.homedir() in scratch. */
async function apply(shape: Shape) {
  cutoverSeams.atCheck = (point) => {
    if (point === 'renamed') shape.during?.();
  };
  const home = process.env.HOME;
  if (shape.env.HOME === undefined) process.env.HOME = path.join(tmp, 'home');
  try {
    return await migrateProject({
      projectRoot: shape.top,
      env: shape.env,
      apply: true,
      checkProcesses: false,
      cwd: shape.cwd,
    });
  } finally {
    process.env.HOME = home;
  }
}

async function preview(shape: Shape) {
  const home = process.env.HOME;
  if (shape.env.HOME === undefined) process.env.HOME = path.join(tmp, 'home');
  try {
    return await migrateProject({
      projectRoot: shape.top,
      env: shape.env,
      apply: false,
      checkProcesses: false,
      cwd: shape.cwd,
    });
  } finally {
    process.env.HOME = home;
  }
}

describe("migrate decides by git's own answers: the plan's 31 shapes (s114-m06)", () => {
  it('covers every shape in the plan, and no other', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...SHAPE_NAMES].sort());
    expect(SHAPE_NAMES).toHaveLength(31);
  });

  const moving = SHAPE_NAMES.filter((name) => EXPECTED[name].verdict === 'moves');
  it.each(moving.filter((name) => name !== 'upper' || CASELESS))(
    '%s moves, and leaves no file exposed or hidden',
    async (name) => {
      const shape = buildShape(tmp, name);
      const before = untracked(shape);
      const result = await apply(shape);
      expect({ success: result.success, error: result.error }).toEqual({
        success: true,
        error: undefined,
      });
      expect(fs.existsSync(path.join(shape.top, 'rbook', 'db', 'rbook.sqlite'))).toBe(true);
      expect(fs.readdirSync(shape.top).filter((name) => name.toLowerCase() === OLD)).toEqual([]);
      const after = untracked(shape);
      // The counting rule of probe M: ignored before (at its new path) and seen after is exposed;
      // seen before outside the record and ignored after is hidden.
      expect(before.ignored.map(moved).filter((file) => after.visible.includes(file))).toEqual([]);
      expect(
        before.visible.filter((file) => !inRecord(file) && after.ignored.includes(file))
      ).toEqual([]);
      const expected = EXPECTED[name];
      if (expected.verdict === 'moves' && expected.note)
        expect(result.data?.left.join('\n')).toMatch(expected.note);
    }
  );
  // upper spells the record CMOS on a disk that folds case; elsewhere it is reported as skipped.
  if (!CASELESS) it.skip('upper: needs a disk that folds case', () => undefined);

  const refusing = SHAPE_NAMES.filter((name) => EXPECTED[name].verdict === 'refuses');
  it.each(refusing)(
    '%s refuses with its kind, and puts the store, the folder and both .gitignore files back',
    async (name) => {
      const shape = buildShape(tmp, name);
      const folder = folderOf(shape.top);
      const ignoreFiles = [
        path.join(shape.top, '.gitignore'),
        path.join(shape.top, folder, '.gitignore'),
      ];
      const bytes = ignoreFiles.map(read);
      const B = snapshotOf(shape, folder);
      expect(B.failure).toBeUndefined();
      const result = await apply(shape);
      expect(result.success).toBe(false);
      const message = result.error?.message ?? '';
      const fired = REFUSAL_KINDS.filter((kind) => message.includes(`${kind}: `));
      const expected = EXPECTED[name] as Extract<Expected, { verdict: 'refuses' }>;
      for (const kind of expected.all ?? []) expect(fired).toContain(kind);
      if (expected.any)
        expect(fired.filter((kind) => expected.any?.includes(kind))).not.toEqual([]);
      expect(message).toContain('nothing was moved');
      // With the record back git answers as before, so the move caused it; a git that failed is
      // never blamed on the move (critic B, round 1, finding 3).
      if (name === 'stubfail') expect(message).not.toContain('the move itself causes this');
      else expect(message).toContain('so the move itself causes this');
      // Back as it was: the store under its old name in the old folder, no guard, both rule files.
      expect(fs.existsSync(path.join(shape.top, folder, 'db', LEGACY.databaseFile))).toBe(true);
      expect(fs.existsSync(path.join(shape.top, 'rbook'))).toBe(false);
      expect(fs.existsSync(path.join(shape.top, JOURNAL))).toBe(false);
      expect(fs.existsSync(path.join(shape.top, LOCK))).toBe(false);
      expect(ignoreFiles.map(read)).toEqual(bytes);
      // The stub git's switch is turned off before git is asked again.
      fs.rmSync(path.join(shape.d, 'flag'), { force: true });
      // The record is back under its old name, so paths are compared as they are (critic A, round 1).
      expect(
        compareSnapshots(B, snapshotOf(shape, folder), { folder, renamed: false }).refusals
      ).toEqual([]);
    }
  );

  it('sparse refuses before any rename, by the live backstop, and its dry run says so', async () => {
    const shape = buildShape(tmp, 'sparse');
    const dry = await preview(shape);
    expect(dry.data?.blocked).toEqual([expect.stringContaining('ignored file(s) visible to git')]);
    const renamed: string[] = [];
    cutoverSeams.atCheck = (point) => void renamed.push(point);
    const result = await apply(shape);
    expect(result.error?.message).toContain('ignored file(s) visible to git');
    expect(renamed).not.toContain('renamed');
    expect(fs.existsSync(path.join(shape.top, OLD, 'db', LEGACY.databaseFile))).toBe(true);
    expect(fs.existsSync(path.join(shape.top, JOURNAL))).toBe(false);
  });
});

describe("the dry run's prediction on probe M's 20 shapes from sprint 112 (s114-m06)", () => {
  const PREDICTED = ['N2b', 'bareLink', 'N5', 'N5ctl', 'F1', 'LWin', 'gitfile'];
  const HEALTHY = ['control', 'W1', 'W3', 'W4', 'W5', 'W6', 'W7', 'lexical', 'C14', 'nested'];
  // The move brings their sources in, which a snapshot before it cannot name (the plan's admitted loss).
  const UNSEEN = ['N1', 'N1top', 'H1'];

  it.each([...PREDICTED, ...HEALTHY, ...UNSEEN])(
    '%s: blocked by nothing, predicted only when git names a file inside the record',
    async (name) => {
      const shape = buildShape(tmp, name);
      const dry = await preview(shape);
      expect(dry.success).toBe(true);
      expect(dry.data?.blocked).toEqual([]);
      const predicted = dry.data?.predicted ?? [];
      if (PREDICTED.includes(name)) {
        expect(predicted).not.toEqual([]);
        for (const line of predicted) expect(line).toMatch(/^the apply may refuse: /);
      } else expect(predicted).toEqual([]);
      expect(dry.data?.left).toContainEqual(
        expect.stringContaining("compares git's answers after the rename")
      );
      // A dry run renames nothing.
      expect(fs.existsSync(path.join(shape.top, 'rbook'))).toBe(false);
    }
  );

  it('predicts a refusal the apply does not make, for a record holding a config file of unrelated settings', async () => {
    const shape = buildShape(tmp, 'control');
    fs.writeFileSync(path.join(shape.top, OLD, 'git.config'), '[user]\n\tname = someone\n');
    git(shape.top, ['config', 'include.path', `../${OLD}/git.config`], shape.env);
    const dry = await preview(shape);
    // Pinned as the prediction's known false alarm (planning critic round 3, finding 3).
    expect(dry.data?.predicted).toEqual([expect.stringContaining(`${OLD}/git.config`)]);
    const result = await apply(shape);
    expect({ success: result.success, error: result.error }).toEqual({
      success: true,
      error: undefined,
    });
    expect(result.data?.left).toContainEqual(expect.stringContaining('no longer reads user.name'));
  });
});
