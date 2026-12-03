// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Tracked source and public test fixtures use neutral project names.
// ABOUTME: Reads historical patterns and retained comment hashes from their sweep records.

import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '../..');

/** s101-m05's project-name pattern (tests/sweeps/s101-m05/before.json), already public. */
function publishedPattern(): RegExp {
  const sweep = path.join(REPO_ROOT, 'tests/sweeps/s101-m05/before.json');
  const literal = JSON.parse(fs.readFileSync(sweep, 'utf8')).patterns.projectNames as string;
  const parts = /^\/(.+)\/([a-z]*)$/.exec(literal);
  if (!parts) throw new Error(`s101-m05's projectNames is not a regex literal: ${literal}`);
  return new RegExp(parts[1], parts[2]);
}

/** Each line the pattern matches, as path:line. A file that is not UTF-8 text fails the check. */
function namedLines(files: ReadonlyArray<{ file: string; bytes: Buffer }>, pattern: RegExp) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  return files.flatMap(({ file, bytes }) => {
    if (bytes.includes(0)) throw new Error(`${file} holds a NUL byte; this check reads text only`);
    return decoder
      .decode(bytes)
      .split('\n')
      .flatMap((line, i) => (pattern.test(line) ? [`${file}:${i + 1}`] : []));
  });
}

describe('tracked source names no private project (s107-m01, #793)', () => {
  const pattern = publishedPattern();

  it('finds no line under src that the published project-name pattern matches', () => {
    const files = execFileSync('git', ['ls-files', '-z', '--', 'src'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
      .split('\0')
      .filter(Boolean);
    expect(files.length).toBeGreaterThan(100);
    const read = files.map((file) => ({
      file,
      bytes: fs.readFileSync(path.join(REPO_ROOT, file)),
    }));
    expect(namedLines(read, pattern)).toEqual([]);
  });

  it('fails when a name comes back, in any letter case', () => {
    // The fixture takes its name from the published pattern, so no name is written here.
    const name = pattern.source.split('|')[0];
    expect(name).toMatch(/^[a-z0-9]+$/);
    const fixture = `export const clean = 1;\n// measured on ${name.toUpperCase()}'s store\n`;
    expect(
      namedLines([{ file: 'src/fixture.ts', bytes: Buffer.from(fixture, 'utf8') }], pattern)
    ).toEqual(['src/fixture.ts:2']);
  });
});

function commentKey(file: string, text: string): string {
  return `${file}\0${createHash('sha256').update(text).digest('hex')}`;
}

/** Exclude nontext files and consume each retained comment occurrence once. */
function namedFixtures(
  files: ReadonlyArray<{ file: string; bytes: Buffer }>,
  pattern: RegExp,
  retained: Set<string>
): string[] {
  return files.flatMap(({ file, bytes }) => {
    const text = bytes.toString('utf8');
    if (bytes.includes(0) || !Buffer.from(text, 'utf8').equals(bytes)) return [];
    return text.split('\n').flatMap((line, index) => {
      if (!pattern.test(line) || retained.delete(commentKey(file, line))) return [];
      return [`${file}:${index + 1}`];
    });
  });
}

describe('tracked public tests use neutral fixture names (s112-m05, #793)', () => {
  const sweep = path.join(REPO_ROOT, 'tests/sweeps/s112-m05/neutral-project-fixtures.json');
  const ledger = JSON.parse(fs.readFileSync(sweep, 'utf8')) as {
    pattern: string;
    flags: string;
    keptComments: Array<{ file: string; sha256: string }>;
  };
  const pattern = new RegExp(ledger.pattern, ledger.flags);

  it('allows exactly the retained incident comments in tracked UTF-8 tests', () => {
    expect(pattern.flags).toBe('i');
    const files = execFileSync('git', ['ls-files', '-z', '--', 'tests'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
      .split('\0')
      .filter((file) => file && !file.startsWith('tests/sweeps/'));
    expect(files.length).toBeGreaterThan(800);
    const read = files.map((file) => ({
      file,
      bytes: fs.readFileSync(path.join(REPO_ROOT, file)),
    }));
    const retained = new Set(ledger.keptComments.map(({ file, sha256 }) => `${file}\0${sha256}`));
    // s114-m07 reworded one retained comment without the name and dropped its key: 32 to 31.
    expect(ledger.keptComments).toHaveLength(31);
    expect(retained.size).toBe(ledger.keptComments.length);
    expect(namedFixtures(read, pattern, retained)).toEqual([]);
    expect([...retained]).toEqual([]);
  });

  it('rejects an extra copy of a retained line and its move to another file', () => {
    const name = pattern.source.split('|')[0];
    expect(name).toMatch(/^[a-z0-9]+$/);
    const line = `  // incident reported by ${name.toUpperCase()}`;
    const retained = new Set([commentKey('tests/fixture.ts', line)]);
    const files = [
      { file: 'tests/fixture.ts', bytes: Buffer.from(`${line}\n${line}\n`) },
      { file: 'tests/other.ts', bytes: Buffer.from(line) },
    ];
    expect(namedFixtures(files, pattern, retained)).toEqual([
      'tests/fixture.ts:2',
      'tests/other.ts:1',
    ]);
    expect([...retained]).toEqual([]);
  });
});
