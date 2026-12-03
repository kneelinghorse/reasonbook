// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s114-m06's real-store positive fire: a copy of this project's own store, with git's info/exclude linked into
// ABOUTME: the old folder, refuses after both renames and comes back with every row and SQLite's verdict unchanged.
import { afterEach, beforeEach, expect, it } from '@jest/globals';
import Database from 'better-sqlite3';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { migrateProject } from '../../src/cli/migrate';
import { cutoverSeams } from '../../src/cli/migrate-store';
import { LEGACY } from '../../src/intelligence/legacy-compat';
import { buildShape, git, unlockShapes } from '../helpers/migrate-shapes';
import { requiresPrivateEvidence } from '../helpers/public-mirror';

const PRIVATE = requiresPrivateEvidence({
  reason:
    "The fire copies this project's own record store, which a public mirror's checkout does not hold.",
  paths: { liveDb: 'rbook/db/rbook.sqlite' },
});

const OLD = LEGACY.recordDirectory;
const STORE = LEGACY.databaseFile;
let tmp: string;
const seams = { ...cutoverSeams };
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-migrate-check-real-')));
});
afterEach(() => {
  Object.assign(cutoverSeams, seams);
  unlockShapes(tmp);
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Every ordinary table's rows, by count and content, and SQLite's verdict (s108-m05's record check). */
function contents(file: string) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const names = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name"
      )
      .all() as Array<{ name: string }>;
    return {
      tables: Object.fromEntries(
        names.map(({ name }) => {
          const rows = db
            .prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`)
            .all()
            .map((row) => JSON.stringify(row))
            .sort();
          return [
            name,
            {
              rows: rows.length,
              sha256: createHash('sha256').update(rows.join('\n')).digest('hex'),
            },
          ];
        })
      ),
      integrity: db.pragma('integrity_check', { simple: true }),
    };
  } finally {
    db.close();
  }
}

PRIVATE.describe(
  "s114-m06 real-store fire: the comparison refuses on a copy of this project's store",
  () => {
    it('refuses after both renames, for an info/exclude linked into the old folder, and puts back every row', async () => {
      const shape = buildShape(tmp, 'control');
      const store = path.join(shape.top, OLD, 'db', STORE);
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${store}${suffix}`, { force: true });
      const live = new Database(PRIVATE.paths.liveDb, { readonly: true, fileMustExist: true });
      try {
        live.prepare('VACUUM INTO ?').run(store);
      } finally {
        live.close();
      }
      // The planted source: git's info/exclude is a link to a file in the old folder.
      fs.writeFileSync(path.join(shape.top, OLD, 'ex.ignore'), '*.bak\n');
      fs.rmSync(path.join(shape.top, '.git', 'info', 'exclude'), { force: true });
      fs.symlinkSync(`../../${OLD}/ex.ignore`, path.join(shape.top, '.git', 'info', 'exclude'));
      fs.writeFileSync(path.join(shape.top, 'other', 'c.bak'), 'c\n');
      expect(
        git(shape.top, ['ls-files', '-o', '-i', '--exclude-standard', '--', 'other'], shape.env)
      ).toContain('other/c.bak');
      const before = contents(store);
      expect(Object.keys(before.tables).length).toBeGreaterThan(10);
      const points: string[] = [];
      cutoverSeams.atCheck = (point) => void points.push(point);
      const result = await migrateProject({
        projectRoot: shape.top,
        env: shape.env,
        apply: true,
        checkProcesses: false,
        cwd: shape.top,
      });
      expect(result.error?.message).toContain('input: infoExclude');
      expect(result.error?.message).toContain('exposed: other/c.bak');
      // The refusal came after both renames, and the record went back through each step.
      expect(points).toEqual([
        'before',
        'between renames',
        'renamed',
        'store back',
        'folder back',
        'prepared',
      ]);
      expect(fs.existsSync(path.join(shape.top, 'rbook'))).toBe(false);
      expect(contents(store)).toEqual(before);
    }, 300_000);
  }
);
