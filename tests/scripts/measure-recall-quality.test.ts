// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Verifies paired recall isolates measurement files and publishes only aggregate evidence.
// ABOUTME: The same snapshot and compiled build must preserve denominators and scores.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import Database from 'better-sqlite3';
import { RBOOK_SCHEMA } from '../../src/tools/rbook/schema';
import { resolveConfigDirectory } from '../../src/intelligence/legacy-compat';
import * as extractor from '../../src/tools/rbook/record-link-extractor';
import * as citations from '../../src/tools/rbook/decision-citations';

const checkout = path.resolve(__dirname, '../..');
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trim();

it('keeps both typed units of a citing row in the same fixed half', () => {
  const { labelHalf } = require('../../scripts/recall-quality-retrieval');
  const rows = Array.from({ length: 24 }, (_, id) => ({ kind: 'decision', rowId: id }));
  const halves = rows.map((row) => labelHalf('project', row));
  expect(new Set(halves)).toEqual(new Set(['tune', 'test']));
  expect(rows.map((row) => labelHalf('project', { ...row, type: 'learning' }))).toEqual(halves);
});

it('counts a citing row with an unknown-time positive as skipped instead of scoring partial truth', () => {
  const { fixedLabels } = require('../../scripts/recall-quality-retrieval');
  const now = Date.now();
  const target = {
    id: 11,
    decision_text: 'Known backup target',
    created_at: new Date(now - 1000).toISOString(),
  };
  const unknown = { id: 12, decision_text: 'Unknown backup target', created_at: null };
  const citing = {
    id: 13,
    decision_text: 'Backup rules use decision #11 and decision #12',
    created_at: new Date(now).toISOString(),
  };
  const decisions = [target, unknown, citing];
  const corpus = {
    projectId: 'fixture',
    decisions,
    learnings: [],
    missions: [],
    collisionInventory: { strategic_decisions: decisions },
  };
  const source = {
    moduleAt: (name: string) => (name.endsWith('decision-citations') ? citations : extractor),
  };
  expect(fixedLabels(corpus, source)).toMatchObject({
    queries: [],
    unknownSourceTimes: 1,
    unknownTargetQueries: 1,
  });
  const mixed = {
    ...corpus,
    decisions: [
      target,
      { ...citing, decision_text: 'Backup rules use decision #11 and learning #12' },
    ],
    learnings: [unknown],
    collisionInventory: { strategic_decisions: [target], learnings: [unknown] },
  };
  expect(fixedLabels(mixed, source)).toMatchObject({
    queries: [{ positiveIds: ['d:11'] }],
    unknownTargetUnits: { decision: 0, learning: 1 },
  });
  const learning = { ...target, id: 12, content: 'Known backup learning' };
  const bare = {
    ...mixed,
    decisions: [
      target,
      { ...citing, decision_text: 'Keep decision #11. Keep learning #12. See #20.' },
    ],
    learnings: [learning],
    collisionInventory: {
      strategic_decisions: [target, { ...target, id: 20 }],
      learnings: [learning],
      constraints: [{ id: 20, created_at: null }],
    },
  };
  expect(fixedLabels(bare, source)).toMatchObject({
    queries: [{ positiveIds: ['l:12'] }],
    unknownTargetUnits: { decision: 1, learning: 0 },
  });
});

it.each(['rbook', 'cmos-mcp'])(
  'protects the actual config when the default %s directory points elsewhere',
  (directory) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-config-alias-'));
    try {
      const base = path.join(scratch, 'operator-home');
      const defaults = path.join(base, '.config');
      const config = path.join(scratch, 'relocated-config');
      fs.mkdirSync(defaults, { recursive: true });
      fs.mkdirSync(config);
      fs.writeFileSync(path.join(config, 'project-graph.sqlite'), 'untouched witness');
      fs.symlinkSync(config, path.join(defaults, directory), 'dir');
      const env = { TMPDIR: config };
      expect(resolveConfigDirectory(env, base)).toBe(path.join(defaults, directory));
      const { assertOutsideConfig } = require('../../scripts/recall-quality-paths');
      expect(() => assertOutsideConfig(config, env, base)).toThrow(/outside the real config/);
      expect(() => assertOutsideConfig(path.join(config, 'new', 'report'), env, base)).toThrow(
        /outside the real config/
      );
      expect(fs.readdirSync(config)).toEqual(['project-graph.sqlite']);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
);

it('pairs scores within the exact same labelled units and uses only common stores for trends', () => {
  const { pairScores, commonStoreTrend } = require('../../scripts/recall-quality-report');
  const before = [{ id: 'row-private', score: 0.5, positives: 2, hits: 1 }];
  expect(pairScores(before, before)).toMatchObject({
    baseline: { mean: 0.5, units: 1, positives: 2, hits: 1 },
    paired: { mean: 0, low: 0, high: 0 },
  });
  expect(() => pairScores(before, [{ ...before[0], id: 'different' }])).toThrow(/unit/);
  const trend = commonStoreTrend(
    [
      { projectId: 'lost', units: 4, mean: 1 },
      { projectId: 'shared', units: 3, mean: 0.5 },
    ],
    [
      { projectId: 'shared', units: 3, mean: 0.75 },
      { projectId: 'new', units: 2, mean: 0 },
    ]
  );
  expect(trend).toEqual({
    removed: ['lost'],
    added: ['new'],
    shared: ['shared'],
    before: 0.5,
    after: 0.75,
  });
});

it('runs a compiled keyword measurement twice on the same SQLite backup without writing to checkout or config', async () => {
  const { buildCommit, measureSnapshot } = require('../../scripts/measure-recall-quality');
  const { ledgerEntry } = require('../../scripts/recall-quality-report');
  const { loadBuild } = require('../../scripts/recall-quality-retrieval');
  const { recordMeasurement, readLedger } = require('../../scripts/recall-quality-record');
  const { captureStores } = require('../../scripts/recall-quality-snapshot');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-quality-test-'));
  try {
    const operatorConfig = resolveConfigDirectory(
      { RBOOK_CONFIG_DIR: path.join(scratch, 'operator-config') },
      os.homedir()
    );
    fs.mkdirSync(operatorConfig);
    const registry = path.join(operatorConfig, 'project-graph.sqlite');
    const storeRoot = path.join(scratch, 'test-project');
    const file = path.join(storeRoot, 'rbook/db/rbook.sqlite');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const graph = new Database(registry);
    graph.exec(
      'CREATE TABLE projects(project_id TEXT, name TEXT, store_path TEXT, archived_at TEXT)'
    );
    graph.prepare('INSERT INTO projects VALUES(?,?,?,NULL)').run('fixture', 'Fixture', storeRoot);
    graph.close();
    const db = new Database(file);
    const now = Date.now();
    const previous = new Date(now - 3600_000).toISOString();
    const measuredAt = new Date(now).toISOString();
    db.exec(RBOOK_SCHEMA);
    db.pragma('foreign_keys = OFF');
    db.prepare("INSERT OR REPLACE INTO metadata(key,value) VALUES('project_id','fixture')").run();
    const insert = db.prepare(
      'INSERT INTO strategic_decisions(id,decision_text,created_at,status) VALUES(?,?,?,?)'
    );
    insert.run(84091, 'PRIVATE_WITNESS file backup retention checksum', previous, 'active');
    insert.run(
      84092,
      'PRIVATE_WITNESS file backup retention follows decision #84091',
      measuredAt,
      'active'
    );
    const longPreview = 'RENDER_WITNESS Tundra basins moonstone wildlife spring baskets. '.repeat(
      30
    );
    for (let id = 84093; id <= 84097; id++) insert.run(id, longPreview, previous, 'active');
    db.close();
    const configBefore = fs.readFileSync(registry);
    const statusBefore = git('status', '--porcelain=v1');
    const digest = path.join(checkout, 'dist/.build-manifest.json');
    const digestBefore = fs.existsSync(digest) ? fs.readFileSync(digest, 'utf8') : null;
    const build = await buildCommit(checkout, 'v4.16.0', path.join(scratch, 'build'));
    const snapshotRoot = path.join(scratch, 'snapshot');
    fs.mkdirSync(snapshotRoot);
    const snapshot = await captureStores({ registry, scratch: snapshotRoot });
    const options = {
      checkout,
      snapshot,
      baseline: build,
      candidate: build,
      measuredAt,
      since: previous,
      includeFrozen: false,
      hookSamples: 1,
      env: { ...process.env, RBOOK_CONFIG_DIR: operatorConfig },
    };
    const first = await measureSnapshot({ ...options, scratch: path.join(scratch, 'first') });
    const second = await measureSnapshot({ ...options, scratch: path.join(scratch, 'second') });
    for (const field of ['recall', 'answers', 'use']) expect(second[field]).toEqual(first[field]);
    expect(first.recall.pooled.all.searchR10).toMatchObject({ paired: { units: 1, mean: 0 } });
    for (const surface of ['firstPrompt', 'laterPrompt']) {
      expect(first.productionHooks.pooled[surface]).toMatchObject({
        selected: { baseline: { units: 1, positives: 1 }, paired: { units: 1, mean: 0 } },
        emitted: { baseline: { units: 1, positives: 1 }, paired: { units: 1, mean: 0 } },
      });
      expect(first.productionHooks.projects[0].metrics[surface]).toEqual(
        first.productionHooks.pooled[surface]
      );
    }
    expect(second.productionHooks).toEqual(first.productionHooks);
    expect(first.hybrid.available).toBe(false);
    expect(first.timing.pooled.baseline.deadline.firstPrompt.query.samples).toBe(1);
    expect(JSON.stringify([first, ledgerEntry(first, 'sprint-fixture', 'baseline')])).not.toMatch(
      /PRIVATE_WITNESS|RENDER_WITNESS|8409[1-7]|positiveIds|retrievedIds|decision_text|sourcePath/
    );

    const { measureProductionPrompt } = require('../../scripts/recall-quality-production-hooks');
    const source = loadBuild(build.root);
    const core = source.moduleAt('cli/core');
    const { HOOK_CAPS, capText } = core;
    const { recallStatePath } = source.moduleAt('cli/recall-runtime');
    const env = {
      RBOOK_CONFIG_DIR: path.join(scratch, 'hook-config'),
      RBOOK_PROJECT_ROOT: storeRoot,
    };
    const hold = { dbPath: file, root: storeRoot };
    const query = 'Check how tundra basins affect moonstone wildlife spring baskets';
    const firstPrompt = await measureProductionPrompt(source, hold, query, {
      env,
      deadlineAtMs: Date.now() + 60_000,
      rawSessionId: 'fixture-first',
    });
    const laterOptions = {
      env,
      deadlineAtMs: Date.now() + 60_000,
      rawSessionId: 'fixture-later',
      later: true,
    };
    const laterPrompt = await measureProductionPrompt(source, hold, query, laterOptions);
    expect(firstPrompt.selected).toEqual(['d:84093', 'd:84094', 'd:84095', 'd:84096', 'd:84097']);
    expect(firstPrompt.emitted).toEqual(firstPrompt.selected);
    expect(laterPrompt.selected).toEqual(['d:84093', 'd:84094', 'd:84095']);
    expect(laterPrompt.emitted).toEqual(laterPrompt.selected);
    for (const result of [firstPrompt, laterPrompt]) {
      expect(result.emittedCharacters).toBeGreaterThan(0);
      expect(result.emittedCharacters).toBeLessThanOrEqual(HOOK_CAPS.prompt);
    }
    // Simulate a tighter final output budget after the compiled verb has rendered its five items.
    const finalCap = jest.spyOn(core, 'capText').mockImplementation((value) => {
      const text = String(value);
      const firstItemEnd = text.indexOf('\n', text.indexOf('\n') + 1);
      return capText(text, firstItemEnd + 40);
    });
    try {
      const clipped = await measureProductionPrompt(source, hold, query, {
        env,
        deadlineAtMs: Date.now() + 60_000,
        rawSessionId: 'fixture-clipped',
      });
      expect(clipped.selected).toEqual(firstPrompt.selected);
      expect(clipped.emitted).toEqual(['d:84093']);
    } finally {
      finalCap.mockRestore();
    }
    const laterState = new Database(recallStatePath(laterOptions.rawSessionId, env), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      // An unseeded first delivery of this query would persist its five nonempty IDs here.
      expect(laterState.prepare('SELECT completed, ids FROM delivery').all()).toEqual([
        { completed: 1, ids: '[]' },
      ]);
      expect(
        laterState.prepare('SELECT typed_id FROM seen ORDER BY typed_id').pluck().all()
      ).toEqual(laterPrompt.emitted);
    } finally {
      laterState.close();
    }
    expect(fs.readdirSync(operatorConfig)).toEqual(['project-graph.sqlite']);
    expect(fs.readFileSync(registry)).toEqual(configBefore);
    expect(git('status', '--porcelain=v1')).toEqual(statusBefore);
    expect(fs.existsSync(digest) ? fs.readFileSync(digest, 'utf8') : null).toBe(digestBefore);

    const evidence = path.join(scratch, 'rbook/research/point.json');
    const roadmap = path.join(scratch, 'rbook/planning/phase-3-master-plan.md');
    const original = '## 10. Measurement\n\nSome figures.\n\n## 11. Other work\n';
    fs.mkdirSync(path.dirname(roadmap), { recursive: true });
    fs.mkdirSync(path.dirname(evidence), { recursive: true });
    fs.writeFileSync(roadmap, original);
    const researchAlias = path.join(scratch, 'research-alias');
    fs.symlinkSync(path.dirname(evidence), researchAlias, 'dir');
    expect(() =>
      recordMeasurement(
        first,
        scratch,
        'sprint-1',
        'baseline',
        path.join(researchAlias, 'recall-quality-ledger.jsonl'),
        []
      )
    ).toThrow(/own output file/);
    expect(readLedger(scratch)).toEqual([]);
    const nativeFs = require('fs');
    const realRename = nativeFs.renameSync;
    const rename = jest.spyOn(nativeFs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('recall-quality-ledger.jsonl'))
        throw new Error('fixture disk failure');
      realRename(from, to);
    });
    try {
      expect(() => recordMeasurement(first, scratch, 'sprint-1', 'baseline', evidence, [])).toThrow(
        'fixture disk failure'
      );
    } finally {
      rename.mockRestore();
    }
    expect(fs.existsSync(evidence)).toBe(false);
    expect(fs.readFileSync(roadmap, 'utf8')).toBe(original);
    expect(readLedger(scratch)).toEqual([]);
    recordMeasurement(first, scratch, 'sprint-1', 'baseline', evidence, []);
    expect(readLedger(scratch)).toEqual([ledgerEntry(first, 'sprint-1', 'baseline')]);
    expect(fs.readFileSync(roadmap, 'utf8')).toContain('Claude Code cite-through');
    expect(() => recordMeasurement(first, scratch, 'sprint-1', 'baseline', evidence, [])).toThrow(
      /already recorded/
    );
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);
