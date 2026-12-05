// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s114-m06's crash protocol: a move killed at each point of the check, what it leaves on disk and what the
// ABOUTME: next --apply does; a phase write that fails, with and without an opener; a stray file under the store's old name.
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import childProcess from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { migrateProject } from '../../src/cli/migrate';
import { cutoverSeams, JOURNAL } from '../../src/cli/migrate-store';
import type { CheckPoint } from '../../src/cli/migrate-state';
import { LEGACY } from '../../src/intelligence/legacy-compat';
import { fixtureKeepAlive } from '../helpers/fixture-keep-alive';
import { buildShape, git, unlockShapes, type Shape } from '../helpers/migrate-shapes';
import {
  prepareUploadServerSources,
  uploadServerSourceLoader,
} from '../helpers/upload-server-source';

const REPO = path.resolve(__dirname, '../..');
const OLD = LEGACY.recordDirectory;
const STORE = LEGACY.databaseFile;
const LOCK = '.rbook-migration.lock';
/** s98-m08's guard for process fixtures under two concurrent full suites. */
const HANG_GUARD_MS = 300_000;

let compiled: string;
let tmp: string;
let held: childProcess.ChildProcess | undefined;
const seams = { ...cutoverSeams };
beforeAll(() => {
  compiled = prepareUploadServerSources(REPO, ['src/cli/migrate.ts']);
}, HANG_GUARD_MS);
afterAll(() => {
  if (compiled) fs.rmSync(compiled, { recursive: true, force: true });
});
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-migrate-crash-')));
});
afterEach(() => {
  Object.assign(cutoverSeams, seams);
  jest.restoreAllMocks();
  held?.kill('SIGKILL');
  held = undefined;
  unlockShapes(tmp);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const run = (shape: Shape) =>
  migrateProject({
    projectRoot: shape.top,
    env: shape.env,
    apply: true,
    checkProcesses: false,
    cwd: shape.top,
  });
const succeeded = (result: { success: boolean; error?: unknown }) =>
  expect({ success: result.success, error: result.error }).toEqual({
    success: true,
    error: undefined,
  });
/** Empties the root .gitignore during the move, so the comparison refuses and the retry then moves. */
const editDuring = (shape: Shape) => path.join(shape.top, '.gitignore');

/** `migrateProject --apply` in its own process, killed at a point of the check. */
function dieAt(
  shape: Shape,
  point: CheckPoint | 'ignore write',
  edit: boolean,
  extra: Record<string, string> = {}
) {
  const script = path.join(tmp, 'die.cjs');
  fs.writeFileSync(
    script,
    `${uploadServerSourceLoader(compiled)}
const state = require(${JSON.stringify(path.join(REPO, 'src/cli/migrate-state.ts'))});
state.cutoverSeams.atCheck = (point) => {
  if (point === 'renamed' && process.env.EDIT_DURING) require('fs').writeFileSync(process.env.EDIT_DURING, '');
  if (point === 'renamed' && process.env.APPEND_DURING) require('fs').appendFileSync(process.env.APPEND_DURING, 'owner/\\n');
  if (point === process.env.DIE_AT) process.kill(process.pid, 'SIGKILL');
};
// 'ignore write': killed as the record's .gitignore is renamed into place, its whole new bytes written.
const fsModule = require('fs');
const realRename = fsModule.renameSync;
fsModule.renameSync = (from, to) => {
  if (process.env.DIE_AT === 'ignore write' && String(from).includes('.gitignore.rbook-')) process.kill(process.pid, 'SIGKILL');
  return realRename(from, to);
};
require(${JSON.stringify(path.join(REPO, 'src/cli/migrate.ts'))})
  .migrateProject({ projectRoot: process.env.ROOT, env: JSON.parse(process.env.SHAPE_ENV), apply: true, checkProcesses: false, cwd: process.env.ROOT })
  .then((result) => { process.stdout.write(JSON.stringify(result)); process.exit(0); });`
  );
  return childProcess.spawnSync(process.execPath, [script], {
    env: {
      ...shape.env,
      ROOT: shape.top,
      SHAPE_ENV: JSON.stringify(shape.env),
      DIE_AT: point,
      ...(edit ? { EDIT_DURING: editDuring(shape) } : {}),
      ...extra,
    },
    encoding: 'utf8',
    timeout: HANG_GUARD_MS,
  });
}

/** What a crash left: the journal's phase, which folders exist, and the store's name in the one that holds it. */
function onDisk(shape: Shape) {
  const journal = path.join(shape.top, JOURNAL);
  const folders = [OLD, 'rbook'].filter((name) => fs.existsSync(path.join(shape.top, name)));
  return {
    phase: fs.existsSync(journal)
      ? (JSON.parse(fs.readFileSync(journal, 'utf8')) as { phase: string }).phase
      : null,
    guard: fs.existsSync(path.join(shape.top, LOCK)),
    folders,
    stores: folders.flatMap((name) =>
      [STORE, 'rbook.sqlite']
        .filter((file) => fs.existsSync(path.join(shape.top, name, 'db', file)))
        .map((file) => `${name}/db/${file}`)
    ),
  };
}

describe("the crash protocol: a move killed at each point of the check (s114-m06, the plan's table)", () => {
  it.each([
    // [point, the comparison refuses first, what is on disk]
    [
      'before',
      false,
      { phase: null, guard: false, folders: [OLD], stores: [`${OLD}/db/${STORE}`] },
    ],
    [
      'between renames',
      false,
      { phase: 'database', guard: true, folders: ['rbook'], stores: [`rbook/db/${STORE}`] },
    ],
    [
      'renamed',
      false,
      { phase: 'database', guard: true, folders: ['rbook'], stores: ['rbook/db/rbook.sqlite'] },
    ],
    [
      'store back',
      true,
      { phase: 'database', guard: true, folders: ['rbook'], stores: [`rbook/db/${STORE}`] },
    ],
    [
      'folder back',
      true,
      { phase: 'database', guard: true, folders: [OLD], stores: [`${OLD}/db/${STORE}`] },
    ],
    [
      'prepared',
      true,
      { phase: 'prepared', guard: true, folders: [OLD], stores: [`${OLD}/db/${STORE}`] },
    ],
  ] as const)(
    'killed at "%s" (refusing first: %s) leaves the files the plan names, and the next --apply recovers and moves',
    async (point, refusing, left) => {
      const shape = buildShape(tmp, 'control');
      const killed = dieAt(shape, point, refusing);
      expect(killed.signal).toBe('SIGKILL');
      expect(onDisk(shape)).toEqual(left);
      // The next --apply recovers what the journal says, then moves; the edit made during the
      // refused move stands, so nothing then differs.
      const next = await run(shape);
      succeeded(next);
      expect(onDisk(shape)).toEqual({
        phase: null,
        guard: false,
        folders: ['rbook'],
        stores: ['rbook/db/rbook.sqlite'],
      });
    },
    HANG_GUARD_MS
  );
});

describe('when the rename back or its phase write cannot be done (s114-m06)', () => {
  /** Makes the next write of the journal fail, as a full or read-only disk would. */
  const failNextJournalWrite = () => {
    const open = fs.openSync;
    let armed = true;
    jest.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (armed && String(file).endsWith(`${JOURNAL}.tmp`)) {
        armed = false;
        throw Object.assign(new Error('EIO: i/o error, open (test)'), { code: 'EIO' });
      }
      return (open as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync);
  };
  const ownerEnded = (top: string) => {
    for (const file of [path.join(top, JOURNAL), path.join(top, LOCK, 'owner.json')])
      if (fs.existsSync(file))
        fs.writeFileSync(
          file,
          JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), pid: 2147483647 })
        );
  };
  function holdOpen(file: string): number {
    const ready = path.join(tmp, 'opened');
    held = childProcess.spawn(
      process.execPath,
      [
        '-e',
        `${fixtureKeepAlive(process.pid)}require('fs').openSync(process.argv[1], 'r');require('fs').writeFileSync(process.argv[2], '');`,
        file,
        ready,
      ],
      { stdio: 'ignore' }
    );
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(ready)) {
      if (Date.now() > deadline) throw new Error('the opener never opened the file');
      Atomics.wait(sleeper, 0, 0, 20);
    }
    return held.pid as number;
  }

  it("a phase write that fails keeps the refusal's reason, and rollback releases the guard", async () => {
    const shape = buildShape(tmp, 'control');
    cutoverSeams.atCheck = (point) => {
      if (point === 'renamed') fs.writeFileSync(editDuring(shape), '');
      if (point === 'folder back') failNextJournalWrite();
    };
    const result = await run(shape);
    expect(result.error?.message).toContain('exposed: other/b.tmp');
    expect(result.error?.message).toContain(
      'migrate renamed the record back but could not record that it had (EIO'
    );
    expect(onDisk(shape)).toEqual({
      phase: null,
      guard: false,
      folders: [OLD],
      stores: [`${OLD}/db/${STORE}`],
    });
  });

  it('with a program holding a record file, that failure keeps the guard until the next --apply, which recovers and moves', async () => {
    const shape = buildShape(tmp, 'control');
    let opener = 0;
    cutoverSeams.atCheck = (point) => {
      if (point === 'renamed') {
        fs.writeFileSync(editDuring(shape), '');
        opener = holdOpen(path.join(shape.top, 'rbook', 'docs', 'a.md'));
      }
      if (point === 'folder back') failNextJournalWrite();
    };
    const result = await run(shape);
    // Rollback runs at phase database, whose open-file check finds the opener.
    expect(result.error?.message).toContain('could not record that it had');
    expect(result.error?.message).toContain(`process ${opener}`);
    expect(onDisk(shape)).toEqual({
      phase: 'database',
      guard: true,
      folders: [OLD],
      stores: [`${OLD}/db/${STORE}`],
    });
    held?.kill('SIGKILL');
    held = undefined;
    cutoverSeams.atCheck = () => undefined;
    jest.restoreAllMocks();
    ownerEnded(shape.top);
    succeeded(await run(shape));
    expect(onDisk(shape).folders).toEqual(['rbook']);
  });

  it("a file that appears under the store's old name keeps the record and guard where they are, naming it as another program's", async () => {
    const shape = buildShape(tmp, 'control');
    const stray = path.join(shape.top, 'rbook', 'db', STORE);
    cutoverSeams.atCheck = (point) => {
      if (point !== 'renamed') return;
      fs.writeFileSync(editDuring(shape), '');
      fs.writeFileSync(stray, 'another program');
    };
    const result = await run(shape);
    expect(result.error?.message).toContain(
      `migrate could not rename the record back: ${stray} appeared during the move`
    );
    expect(result.error?.message).toContain("another program's database, not the record's");
    expect(onDisk(shape)).toEqual({
      phase: 'database',
      guard: true,
      folders: ['rbook'],
      stores: [`rbook/db/${STORE}`, 'rbook/db/rbook.sqlite'],
    });
    // The owner moves it aside; the next --apply puts the record back and moves it.
    cutoverSeams.atCheck = () => undefined;
    fs.renameSync(stray, path.join(shape.d, 'aside.sqlite'));
    ownerEnded(shape.top);
    succeeded(await run(shape));
    expect(onDisk(shape).stores).toEqual(['rbook/db/rbook.sqlite']);
  });

  it("a refusal whose own undo fails names the rbook/ lines it leaves in the root .gitignore (the plan's admitted residue)", async () => {
    const shape = buildShape(tmp, 'twin');
    fs.writeFileSync(path.join(shape.top, OLD, 'future.ignore'), '*.later\n');
    git(shape.top, ['config', 'core.excludesFile', `${shape.top}/${OLD}/future.ignore`], shape.env);
    cutoverSeams.atCheck = (point) => {
      if (point === 'renamed') fs.mkdirSync(path.join(shape.top, OLD, 'docs'), { recursive: true });
    };
    const result = await run(shape);
    expect(result.error?.message).toContain('recovery failed');
    expect(result.error?.message).toContain(
      `${path.join(shape.top, '.gitignore')} keeps the rbook/ lines migrate added (/rbook/jobs/*.pdf)`
    );
    expect(fs.readFileSync(path.join(shape.top, '.gitignore'), 'utf8')).toContain(
      '/rbook/jobs/*.pdf'
    );
  });

  it("keeps the record's rules when migrate's own write of its .gitignore fails, leaving no temporary file (critic A, round 2)", async () => {
    const shape = buildShape(tmp, 'control');
    const ignore = path.join(shape.top, OLD, '.gitignore');
    const bytes = fs.readFileSync(ignore);
    const rename = fs.renameSync;
    jest.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      if (String(from).startsWith(`${ignore}.rbook-`))
        throw Object.assign(new Error('ENOSPC: no space left on device (test)'), {
          code: 'ENOSPC',
        });
      return rename(from, to);
    }) as typeof fs.renameSync);
    const result = await run(shape);
    jest.restoreAllMocks();
    expect(result.error?.message).toContain('ENOSPC');
    expect(fs.readFileSync(ignore)).toEqual(bytes);
    expect(
      fs.readdirSync(path.join(shape.top, OLD)).filter((name) => name.includes('.rbook-'))
    ).toEqual([]);
    expect(onDisk(shape).guard).toBe(false);
  });

  it("killed as it writes the record's .gitignore, the next --apply finds the old rules, clears the temporary file and moves (critic A, round 2)", async () => {
    const shape = buildShape(tmp, 'control');
    fs.appendFileSync(path.join(shape.top, OLD, '.gitignore'), 'SESSIONS.jsonl\n');
    git(shape.top, ['commit', '-qam', 'session rule'], shape.env);
    const killed = dieAt(shape, 'ignore write', false);
    expect(killed.signal).toBe('SIGKILL');
    expect(fs.readFileSync(path.join(shape.top, OLD, '.gitignore'), 'utf8')).toContain(
      'SESSIONS.jsonl'
    );
    succeeded(await run(shape));
    const record = path.join(shape.top, 'rbook');
    expect(fs.readFileSync(path.join(record, '.gitignore'), 'utf8')).toContain('SESSIONS.jsonl');
    expect(fs.readdirSync(record).filter((name) => name.includes('.rbook-'))).toEqual([]);
  });

  it("a restore of the record's .gitignore that fails keeps migrate's edit and the guard, and the next --apply restores the rules and moves (critic A, round 2)", async () => {
    const shape = buildShape(tmp, 'control');
    fs.appendFileSync(path.join(shape.top, OLD, '.gitignore'), 'SESSIONS.jsonl\n');
    git(shape.top, ['commit', '-qam', 'session rule'], shape.env);
    const ignore = path.join(shape.top, OLD, '.gitignore');
    const open = fs.openSync;
    cutoverSeams.atCheck = (point) => {
      if (point === 'renamed') fs.writeFileSync(editDuring(shape), '');
      if (point !== 'prepared') return;
      jest.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
        if (String(file).startsWith(`${ignore}.rbook-`))
          throw Object.assign(new Error('ENOSPC: no space left on device (test)'), {
            code: 'ENOSPC',
          });
        return (open as (...args: unknown[]) => number)(file, ...rest);
      }) as typeof fs.openSync);
    };
    const refused = await run(shape);
    jest.restoreAllMocks();
    cutoverSeams.atCheck = () => undefined;
    expect(refused.error?.message).toContain('recovery failed: ENOSPC');
    expect(onDisk(shape).guard).toBe(true);
    ownerEnded(shape.top);
    succeeded(await run(shape));
    expect(fs.readFileSync(path.join(shape.top, 'rbook', '.gitignore'), 'utf8')).toContain(
      'SESSIONS.jsonl'
    );
  });

  it('puts back a record .gitignore deleted during a refused move, since leaving it gone would show the store to git (critic A, round 2)', async () => {
    const shape = buildShape(tmp, 'F1');
    const ignore = path.join(shape.top, OLD, '.gitignore');
    const bytes = fs.readFileSync(ignore);
    cutoverSeams.atCheck = (point) => {
      if (point === 'renamed') fs.rmSync(path.join(shape.top, 'rbook', '.gitignore'));
    };
    const result = await run(shape);
    expect(result.error?.message).toContain('input: excludes');
    expect(result.error?.message).not.toContain('changed during the move');
    expect(fs.readFileSync(ignore)).toEqual(bytes);
  });

  it("after a crash, an edit made to the record's .gitignore during the move is kept and said, and the retry still moves (critic A, round 2)", async () => {
    const shape = buildShape(tmp, 'control');
    const killed = dieAt(shape, 'renamed', false, {
      APPEND_DURING: path.join(shape.top, 'rbook', '.gitignore'),
    });
    expect(killed.signal).toBe('SIGKILL');
    const next = await run(shape);
    succeeded(next);
    expect(next.data?.left).toContainEqual(
      expect.stringContaining('changed during the move, so migrate left it as it is')
    );
    expect(fs.readFileSync(path.join(shape.top, 'rbook', '.gitignore'), 'utf8')).toContain(
      'owner/'
    );
  });
});
