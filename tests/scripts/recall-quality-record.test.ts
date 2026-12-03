// SPDX-License-Identifier: Apache-2.0
// ABOUTME: The roadmap holds one table per recall series, and each row goes to its own table.
// ABOUTME: Appending at the end of the section would put one series under the other's columns.

// Without an import or export, TypeScript would put this file's names in one scope with every
// other such test file, and whichever compiled second would fail.
export {};

const { insertRow, roadmapRow, tables } = require('../../scripts/recall-quality-record');

const score = (mean: number, units: number) => ({ mean, units });
const entry = (sprint: string) => ({
  sprint,
  point: 'close',
  measuredAt: `measured-${sprint}`,
  projects: new Array(3),
  searchR10: { candidate: score(0.8, 891) },
});
const report = (failed: string[] = [], guarded = 6) => ({
  registered: 3,
  use: { pooled: null },
  guards: { failed, guarded },
  v2: {
    cells: {
      fullTop10: { candidate: score(0.81, 1900) },
      maskedSentenceTop5: { candidate: score(0.68, 1500) },
    },
    oldBands: {
      '30To90Days': { fullTop10: { candidate: score(0.43, 128) } },
      over90Days: { fullTop10: { candidate: null } },
    },
    replay: {
      byAge: {
        '30To90Days': { maskedSentenceTop5: { paired: { mean: 0.01, units: 304 } } },
        over90Days: { maskedSentenceTop5: { paired: { mean: -0.018, units: 377 } } },
      },
    },
  },
});
const bare = '## 10. Measurement\n\nSome figures.\n\n## 11. Other work\n\nKept.\n';
const rows = (content: string): string[] =>
  content.split('\n').filter((line) => line.startsWith('| sprint-'));
/** The roadmap as a close from before the second series left it: one table, one row. */
const before = insertRow(
  bare,
  tables.v1,
  '| sprint-1 close | measured-sprint-1 | 3 / 3 | 0.8000 (891) | — / — / — | — / — / — | [Receipt](one.json) |'
);

it('adds each series to its own table, in the order the closes were recorded', () => {
  expect(before).not.toContain('v2 units');
  let content = roadmapRow(report(), entry('sprint-2'), before, 'two.json');
  content = roadmapRow(report(['searchR5: store Small']), entry('sprint-3'), content, 'three.json');

  expect(content.match(/### Paired recall quality at close/g)).toHaveLength(1);
  expect(content.match(/\| Sprint and point \|/g)).toHaveLength(2);
  expect(rows(content)).toEqual([
    '| sprint-1 close | measured-sprint-1 | 3 / 3 | 0.8000 (891) | — / — / — | — / — / — | [Receipt](one.json) |',
    '| sprint-2 close | measured-sprint-2 | 3 / 3 | 0.8000 (891) | — / — / — | — / — / — | [Receipt](two.json) |',
    '| sprint-3 close | measured-sprint-3 | 3 / 3 | 0.8000 (891) | — / — / — | — / — / — | [Receipt](three.json) |',
    '| sprint-2 close | 1900 | 0.6800 (1500) | 0.4300 (128) | Unavailable | +0.0100 (304) / −0.0180 (377) | None failed |',
    '| sprint-3 close | 1900 | 0.6800 (1500) | 0.4300 (128) | Unavailable | +0.0100 (304) / −0.0180 (377) | searchR5: store Small |',
  ]);
  // The first table's rows stay under its header, before the second table's introduction.
  const second = content.indexOf('This series uses the v2 labels');
  expect(content.indexOf('| sprint-3 close | measured-sprint-3')).toBeLessThan(second);
  expect(content.indexOf('| sprint-2 close | 1900')).toBeGreaterThan(second);
  expect(content.startsWith('## 10. Measurement\n\nSome figures.\n\n')).toBe(true);
  expect(content.endsWith('\n\n## 11. Other work\n\nKept.\n')).toBe(true);
});

it('writes into a second table that exists with no row yet, and adds it once', () => {
  // The roadmap carries the second table from the mission that built it; the first close fills it.
  const prepared = insertRow(before, tables.v2, null);
  expect(prepared).toContain('| Sprint and point | v2 units |');
  expect(insertRow(prepared, tables.v2, null)).toBe(prepared);
  const content = roadmapRow(report(), entry('sprint-2'), prepared, 'two.json');
  expect(content.match(/\| Sprint and point \| v2 units \|/g)).toHaveLength(1);
  expect(rows(content).slice(-1)).toEqual([
    '| sprint-2 close | 1900 | 0.6800 (1500) | 0.4300 (128) | Unavailable | +0.0100 (304) / −0.0180 (377) | None failed |',
  ]);
  const rule = content.indexOf(
    '| --- | --- | --- | --- | --- | --- | --- |',
    content.indexOf('v2 units')
  );
  expect(content.indexOf('| sprint-2 close | 1900')).toBeGreaterThan(rule);
});

it('names every failed guard in its cell, and says when no guard could be applied', () => {
  const last = (given: ReturnType<typeof report>): string =>
    rows(roadmapRow(given, entry('sprint-2'), before, 'two.json')).slice(-1)[0];
  // A "|" in a store's name would otherwise end the cell and give the row an eighth column.
  expect(last(report(['searchR10: store A|B', 'searchR5: store C']))).toBe(
    '| sprint-2 close | 1900 | 0.6800 (1500) | 0.4300 (128) | Unavailable | +0.0100 (304) / −0.0180 (377) | searchR10: store A\\|B; searchR5: store C |'
  );
  expect(last(report([], 0))).toMatch(/ \| None applied \|$/);
});

it('finds a table by its header line and rule inside §10, not by the header’s words elsewhere', () => {
  const { header } = tables.v2;
  const rule = '| --- | --- | --- | --- | --- | --- | --- |';
  const copy = `${header}\n${rule}\n| elsewhere | 1 | 2 | 3 | 4 | 5 | 6 |\n`;
  // The same table in an earlier section and after §11, and the header quoted in §10's own prose.
  const quoted = `Some figures. The second table opens with:\n${header}\nand a rule.`;
  const content = `## 9. Gates\n\n${copy}\n${before.replace('Some figures.', quoted)}\n${copy}`;
  expect(content.split(copy)).toHaveLength(3);

  const next = roadmapRow(report(), entry('sprint-2'), content, 'two.json');
  const section = next.slice(next.indexOf('## 10. Measurement'), next.indexOf('## 11. '));
  // §10 gained its own second table with the row; the quoted header took nothing.
  expect(section).toContain(`${header}\n${rule}\n| sprint-2 close | 1900 |`);
  expect(section).toContain(`${quoted}\n\n`);
  // Both copies outside §10 are as they were.
  expect(next.split(copy)).toHaveLength(3);
  expect(rows(next).filter((row) => row.startsWith('| sprint-2 close'))).toHaveLength(2);
});

it('refuses a roadmap whose measurement section it cannot find', () => {
  expect(() => roadmapRow(report(), entry('sprint-1'), '## 9. Gates\n', 'x.json')).toThrow(
    /§10 could not be located/
  );
});
