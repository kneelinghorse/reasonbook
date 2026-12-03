// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s114-m04 (case 7) — putting back migrate's rbook/ twins goes through every file, leaves no temporary file,
// ABOUTME: and names each .gitignore it could not restore, so one failure never strands the others twinned.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { IgnorePlan } from '../../src/cli/migrate-ignore';
import { restoreTwins, writeTwins, type WrittenTwins } from '../../src/cli/migrate-twins';

const BEFORE = 'cmos/x/\n';
const AFTER = 'cmos/x/\n/rbook/x/\n';
const FOLDERS = ['a', 'b', 'c'];

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-migrate-twins-')));
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A .gitignore in each of three folders, each holding the given text. */
function three(text: string): string[] {
  return FOLDERS.map((name) => {
    fs.mkdirSync(path.join(tmp, name));
    const file = path.join(tmp, name, '.gitignore');
    fs.writeFileSync(file, text);
    return file;
  });
}
const read = (file: string) => fs.readFileSync(file, 'utf8');
/** Whatever else lies beside the three .gitignore files: a replace's temporary file, if one stayed. */
const strays = () =>
  FOLDERS.flatMap((name) =>
    fs.readdirSync(path.join(tmp, name)).filter((entry) => entry !== '.gitignore')
  );

/**
 * Fails the given renames onto a file, counted per target from 1, as a file the owner locked would
 * refuse; every other rename runs.
 */
function failRenames(failing: ReadonlyMap<string, readonly number[]>) {
  const rename = fs.renameSync;
  const seen = new Map<string, number>();
  jest.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
    const target = String(to);
    const call = (seen.get(target) ?? 0) + 1;
    seen.set(target, call);
    if (failing.get(target)?.includes(call))
      throw Object.assign(new Error(`EPERM: simulated rename failure onto ${target}`), {
        code: 'EPERM',
      });
    return rename(from, to);
  }) as typeof fs.renameSync);
}

describe('restoreTwins (s114-m04, case 7)', () => {
  it('puts back the other two when the first restore fails, leaves no temporary file, and names the one it could not', () => {
    // Before s114-m04 the first failure ended the loop: the other two stayed twinned, and the failed
    // replace's temporary file stayed beside the first.
    const files = three(AFTER);
    const written: WrittenTwins[] = files.map((file) => ({ file, before: BEFORE, after: AFTER }));
    failRenames(new Map([[files[0], [1]]]));
    const left = restoreTwins(written);
    jest.restoreAllMocks();
    expect(read(files[1])).toBe(BEFORE);
    expect(read(files[2])).toBe(BEFORE);
    expect(read(files[0])).toBe(AFTER);
    expect(strays()).toEqual([]);
    expect(left).toHaveLength(1);
    expect(left[0]).toContain(files[0]);
    expect(left[0]).toContain(`EPERM: simulated rename failure onto ${files[0]}`);
    expect(left[0]).toContain(
      'so it keeps its rbook/ lines; remove those lines, since the record did not move.'
    );
  });

  it('on a retry, whose record has moved, tells the owner to keep the lines it could not take out', () => {
    // The build critic, round 1, finding 2: "since the record did not move" is false on a retry.
    const files = three(AFTER);
    fs.appendFileSync(files[2], 'saved.log\n');
    failRenames(new Map([[files[0], [1]]]));
    const left = restoreTwins(
      files.map((file) => ({ file, before: BEFORE, after: AFTER })),
      true
    );
    jest.restoreAllMocks();
    expect(read(files[1])).toBe(BEFORE);
    expect(left).toHaveLength(2);
    expect(left[0]).toContain(
      'so it keeps its rbook/ lines; keep those lines, which the moved record needs.'
    );
    expect(left[1]).toBe(
      `${files[2]} changed after migrate added its rbook/ lines, so migrate left it as it is; keep those lines, which the moved record needs.`
    );
    expect(left.join(' ')).not.toContain('did not move');
  });

  it('still leaves a file the owner changed as it is, and says so, beside one it puts back', () => {
    const files = three(AFTER);
    fs.appendFileSync(files[0], 'saved.log\n');
    const left = restoreTwins(files.map((file) => ({ file, before: BEFORE, after: AFTER })));
    expect(read(files[0])).toBe(`${AFTER}saved.log\n`);
    expect(read(files[1])).toBe(BEFORE);
    expect(read(files[2])).toBe(BEFORE);
    expect(left).toEqual([
      `${files[0]} changed after migrate added its rbook/ lines, so migrate left it as it is; remove those lines, since the record did not move.`,
    ]);
  });
});

describe('writeTwins (s114-m04, case 7)', () => {
  it('a write that fails puts back every file written before it, past one it cannot put back, and names that one', () => {
    const files = three(BEFORE);
    const plan = {
      chain: files.map((file) => ({
        file,
        dirRel: '',
        rel: 'cmos',
        before: BEFORE,
        after: AFTER,
        added: ['/rbook/x/'],
      })),
    } as unknown as IgnorePlan;
    // c's write fails; then a's restore fails (its second rename), while b's restore runs.
    failRenames(
      new Map([
        [files[2], [1]],
        [files[0], [2]],
      ])
    );
    let message = '';
    try {
      writeTwins(plan);
    } catch (error) {
      message = (error as Error).message;
    }
    jest.restoreAllMocks();
    expect(message).toContain(`EPERM: simulated rename failure onto ${files[2]}`);
    expect(message).toContain(`migrate could not put back ${files[0]}`);
    expect(read(files[1])).toBe(BEFORE);
    expect(read(files[2])).toBe(BEFORE);
    expect(read(files[0])).toBe(AFTER);
    expect(strays()).toEqual([]);
  });

  it('on a retry, a file changed since the plan read it says migrate wrote none, not that nothing moved', () => {
    const files = three(BEFORE);
    const plan = {
      chain: files.map((file) => ({
        file,
        dirRel: '',
        rel: 'cmos',
        before: BEFORE,
        after: AFTER,
        added: ['/rbook/x/'],
      })),
    } as unknown as IgnorePlan;
    fs.appendFileSync(files[1], 'saved.log\n');
    expect(() => writeTwins(plan, true)).toThrow(
      `${files[1]} changed while migrate was writing its rbook/ lines, so migrate wrote none. Retry once it is saved.`
    );
    expect(() => writeTwins(plan)).toThrow('nothing was moved');
    expect(files.map(read)).toEqual([BEFORE, `${BEFORE}saved.log\n`, BEFORE]);
  });
});
