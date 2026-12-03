// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Exercises recall measurement snapshots against real registry and store files.
// ABOUTME: Verifies explicit exclusions, WAL coverage, and isolation from the resolved config.
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as sqliteVec from 'sqlite-vec';
import { resolveConfigDirectory } from '../../src/intelligence/legacy-compat';
import * as extractor from '../../src/tools/rbook/record-link-extractor';

const { buildLabels } = require('../../scripts/build-retrieval-labels');

type CaptureResult = {
  registered: number;
  stores: Array<{
    projectId: string;
    name: string;
    hasVectors: boolean;
    file: string;
    corpus: {
      decisions: unknown[];
      collisionInventory: { strategic_decisions: unknown[] };
    };
  }>;
  skipped: unknown[];
};

let root: string;
let config: string;
let registry: string;
let scratch: string;

const {
  captureStores,
}: {
  captureStores(options: {
    registry?: string;
    storeFiles?: string[];
    scratch: string;
    timeoutMs: number;
    configRoot?: string;
  }): Promise<CaptureResult>;
} = require('../../scripts/recall-quality-snapshot');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-recall-snapshot-test-'));
  config = resolveConfigDirectory({ RBOOK_CONFIG_DIR: path.join(root, 'real config') }, root);
  scratch = path.join(root, 'scratch');
  fs.mkdirSync(config);
  fs.mkdirSync(scratch);
  registry = path.join(config, 'project-graph.sqlite');
  const db = new Database(registry);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE projects (project_id TEXT PRIMARY KEY, name TEXT, store_path TEXT, archived_at INTEGER)`);
  db.close();
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function register(id: string | null, name: string, location: string, archivedAt?: number) {
  const db = new Database(registry);
  try {
    db.prepare('INSERT INTO projects VALUES (?,?,?,?)').run(id, name, location, archivedAt ?? null);
  } finally {
    db.close();
  }
}

function store(id: string, legacy = false, configStore = false) {
  const location = path.join(configStore ? config : root, id);
  const directory = path.join(location, legacy ? 'cmos' : 'rbook', 'db');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, legacy ? 'cmos.sqlite' : 'rbook.sqlite');
  return { location, file, db: new Database(file) };
}

function createCorpus(db: Database.Database, projectId: string | null) {
  db.exec(`
    CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE strategic_decisions (
      id INTEGER PRIMARY KEY, project_id TEXT, created_at TEXT, decision_text TEXT,
      status TEXT, superseded_by INTEGER, sprint_id TEXT, evidence TEXT
    );
    CREATE TABLE learnings (
      id INTEGER PRIMARY KEY, project_id TEXT, created_at TEXT, content TEXT, status TEXT,
      sprint_id TEXT
    );
    CREATE TABLE missions (
      id TEXT PRIMARY KEY, project_id TEXT, created_at TEXT, started_at TEXT,
      objective TEXT, success_criteria TEXT
    );
    CREATE TABLE sprints (id TEXT PRIMARY KEY, start_date TEXT, end_date TEXT, status TEXT);
    CREATE VIRTUAL TABLE decisions_fts USING fts5(decision_text);
  `);
  if (projectId) db.prepare("INSERT INTO metadata VALUES ('project_id',?)").run(projectId);
}

function digestTree(directory: string, contents = true): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return digestTree(file, contents);
    const stat = fs.statSync(file, { bigint: true });
    if (!contents) return [`${file} ${stat.size} ${stat.mtimeNs}`];
    return [
      `${file} ${stat.mtimeNs} ${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`,
    ];
  });
}

it('backs up WAL commits and reports unavailable stores while protecting real config files', async () => {
  const now = new Date().toISOString();
  const healthy = store('healthy');
  const locked = store('locked');
  const old = store('old', true);
  const unreadable = store('unreadable');
  const unidentified = store('unidentified');
  const localConfig = store('config-store', false, true);
  createCorpus(healthy.db, 'healthy');
  createCorpus(locked.db, 'locked');
  createCorpus(unidentified.db, null);
  createCorpus(localConfig.db, 'config-store');
  {
    const schema = fs.readFileSync(
      path.join(__dirname, '../fixtures/old-schemas/schema-2.1.sql'),
      'utf8'
    );
    old.db.exec(schema);
    old.db.exec("INSERT INTO metadata VALUES ('project_id','old')");
  }
  old.db.close();
  unreadable.db.close();
  fs.writeFileSync(unreadable.file, 'Invalid SQLite input');
  unidentified.db.close();
  localConfig.db.exec('PRAGMA journal_mode=WAL');
  localConfig.db.close();

  healthy.db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  const decision = healthy.db.prepare(`INSERT INTO strategic_decisions
    (id,project_id,created_at,decision_text,status) VALUES (?,?,?,?, 'active')`);
  decision.run(1, 'healthy', now, 'Committed in the WAL');
  decision.run(2, 'healthy', null, 'Chronology is unknown. Follow decision #1.');
  decision.run(3, 'foreign', now, 'Exclude foreign row text');
  locked.db.exec('BEGIN EXCLUSIVE');
  register('healthy', 'Healthy', healthy.location);
  register('locked', 'Locked', locked.location);
  register('old', 'Old schema', old.location);
  register('unreadable', 'Unreadable', unreadable.location);
  register('unidentified', 'Unidentified store', unidentified.location);
  register(null, 'Unidentified registry row', healthy.location);
  register('config-store', 'Config store', localConfig.location);
  register('missing', 'Missing', path.join(root, 'absent'));
  register('archived', 'Archived', healthy.location, Date.now());
  const before = digestTree(config);

  try {
    const result = await captureStores({ registry, scratch, timeoutMs: 75 });
    expect(result.registered).toBe(8);
    expect(result.stores.map(({ projectId }) => projectId)).toEqual(['config-store', 'healthy']);
    const [configEntry, healthyEntry] = result.stores;
    expect(configEntry.hasVectors).toBe(false);
    expect(healthyEntry.hasVectors).toBe(false);
    expect(healthyEntry.corpus.decisions).toMatchObject([
      { id: 1, created_at: now, decision_text: 'Committed in the WAL' },
      { id: 2, created_at: null, decision_text: 'Chronology is unknown. Follow decision #1.' },
    ]);
    expect(healthyEntry.corpus.collisionInventory.strategic_decisions).toContainEqual({
      id: 3,
      created_at: now,
      project_id: 'foreign',
    });
    expect(JSON.stringify(healthyEntry.corpus)).not.toContain('Exclude foreign row text');
    expect(buildLabels(healthyEntry.corpus, extractor)).toMatchObject({
      queries: [],
      unknownSourceTimes: 1,
    });
    expect(fs.statSync(healthyEntry.file).mode & 0o222).toBe(0);
    const captured = new Database(healthyEntry.file, { readonly: true, fileMustExist: true });
    try {
      expect(captured.prepare('SELECT COUNT(*) FROM strategic_decisions').pluck().get()).toBe(3);
    } finally {
      captured.close();
    }
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { projectId: 'locked', name: 'Locked', reason: 'locked' },
        { projectId: 'old', name: 'Old schema', reason: 'unsupported-schema' },
        { projectId: 'unreadable', name: 'Unreadable', reason: 'unreadable' },
        { projectId: 'unidentified', name: 'Unidentified store', reason: 'missing-project-id' },
        { projectId: null, name: 'Unidentified registry row', reason: 'missing-project-id' },
        { projectId: 'missing', name: 'Missing', reason: 'missing' },
      ])
    );
    expect(digestTree(config)).toEqual(before);
  } finally {
    locked.db.close();
    healthy.db.close();
  }
});

it('reads a registry row committed only in WAL without touching the live registry sidecars', async () => {
  const fixture = store('wal', true);
  createCorpus(fixture.db, 'wal');
  sqliteVec.load(fixture.db);
  fixture.db.exec(
    'CREATE VIRTUAL TABLE decisions_vec USING vec0(decision_id INTEGER PRIMARY KEY, embedding FLOAT[384])'
  );
  const decision = fixture.db.prepare(
    "INSERT INTO strategic_decisions(id,project_id,created_at,decision_text,status) VALUES (?,?,?,?,'active')"
  );
  const at = new Date().toISOString();
  decision.run(1, 'wal', at, 'Local decision');
  decision.run(2, 'foreign', at, 'Foreign decision');
  const vector = fixture.db.prepare('INSERT INTO decisions_vec VALUES (CAST(? AS INTEGER),?)');
  vector.run(1, Buffer.alloc(384 * 4));
  vector.run(2, Buffer.alloc(384 * 4));
  fixture.db.close();
  const writer = new Database(registry);
  try {
    writer.exec('PRAGMA wal_autocheckpoint=0');
    writer.prepare('INSERT INTO projects VALUES (?,?,?,NULL)').run('wal', 'WAL', fixture.location);
    expect(fs.statSync(registry + '-wal').size).toBeGreaterThan(0);
    const before = digestTree(config);
    const result = await captureStores({ registry, scratch, timeoutMs: 75 });
    expect(result.stores).toMatchObject([
      { projectId: 'wal', hasVectors: true, vectorRows: { decisions: 1, learnings: 0 } },
    ]);
    expect(digestTree(config)).toEqual(before);
  } finally {
    writer.close();
  }
});

it('fails loudly for an empty active registry without creating WAL sidecars there', async () => {
  register('archived', 'Archived', root, Date.now());
  const before = digestTree(config);
  await expect(captureStores({ registry, scratch, timeoutMs: 75 })).rejects.toThrow(
    /no active registered stores/i
  );
  expect(digestTree(config)).toEqual(before);
});

it('refuses a scratch directory under the protected config before writing anything', async () => {
  const alias = path.join(root, 'scratch alias');
  fs.symlinkSync(config, alias, 'dir');
  const before = digestTree(config);
  await expect(captureStores({ registry, scratch: alias, timeoutMs: 75 })).rejects.toThrow(
    /scratch.*outside.*config/i
  );
  expect(digestTree(config)).toEqual(before);
});

it('does not create SQLite sidecars in a closed WAL store outside config', async () => {
  const fixture = store('closed-wal');
  createCorpus(fixture.db, 'closed-wal');
  fixture.db.pragma('journal_mode = WAL');
  fixture.db.close();
  const aliasRoot = path.join(root, 'aliased-store');
  const alias = path.join(aliasRoot, 'rbook/db/rbook.sqlite');
  fs.mkdirSync(path.dirname(alias), { recursive: true });
  fs.symlinkSync(fixture.file, alias, 'file');
  register('closed-wal', 'Closed WAL store', aliasRoot);
  const before = digestTree(fixture.location);
  expect(before).toHaveLength(1);

  const result = await captureStores({ registry, scratch, timeoutMs: 75 });

  expect(result.stores.map(({ projectId }) => projectId)).toEqual(['closed-wal']);
  expect(digestTree(fixture.location)).toEqual(before);
});

it.each(['DELETE', 'WAL'])(
  'skips a %s store under config whose actual SQLite file denies readers',
  async (mode) => {
    const fixture = store('held-exclusive', false, true);
    fixture.db.pragma(`journal_mode = ${mode}`);
    if (mode === 'WAL') fixture.db.pragma('locking_mode = EXCLUSIVE');
    createCorpus(fixture.db, 'held-exclusive');
    fixture.db.exec('BEGIN EXCLUSIVE');
    register('held-exclusive', 'Held exclusive', fixture.location);
    // Reading the file through another descriptor in this process would release the lock.
    const before = digestTree(config, false);
    try {
      const result = await captureStores({ registry, scratch, timeoutMs: 75 });
      expect(result.stores).toEqual([]);
      expect(result.skipped).toEqual([
        { projectId: 'held-exclusive', name: 'Held exclusive', reason: 'locked' },
      ]);
      expect(digestTree(config, false)).toEqual(before);
    } finally {
      fixture.db.close();
    }
  }
);

it('reports Python 3 as a dependency when there is no staging interpreter', async () => {
  const originalPath = process.env.PATH;
  process.env.PATH = path.join(root, 'missing-bin');
  const before = digestTree(config);
  try {
    await expect(captureStores({ registry, scratch, timeoutMs: 75 })).rejects.toThrow(/Python 3/);
    expect(digestTree(config)).toEqual(before);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

it('keeps the canonical registry directory protected when its path is a symlink', async () => {
  const aliasRoot = path.join(root, 'alias-dir');
  fs.mkdirSync(aliasRoot);
  const alias = path.join(aliasRoot, 'project-graph.sqlite');
  fs.symlinkSync(registry, alias, 'file');
  const before = digestTree(config);

  await expect(captureStores({ registry: alias, scratch: config, timeoutMs: 75 })).rejects.toThrow(
    /scratch.*outside.*config/i
  );
  expect(digestTree(config)).toEqual(before);
});

describe('a list of store files in place of the registry (s114-m01)', () => {
  // The one check on stores the tuning never scored reads files no registry row names, one of
  // which sits in no project layout. Each is identified by what it says of itself.
  function looseStore(file: string, projectId: string | null, name?: string, index = true): string {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const db = new Database(target);
    try {
      createCorpus(db, projectId);
      if (name) db.prepare("INSERT INTO metadata VALUES ('project_name',?)").run(name);
      if (!index) db.exec('DROP TABLE decisions_fts');
      db.prepare(
        `INSERT INTO strategic_decisions (id,project_id,created_at,decision_text,status)
         VALUES (1,?,?,?, 'active')`
      ).run(projectId, new Date().toISOString(), `Decision of ${file}`);
    } finally {
      db.close();
    }
    return target;
  }

  it('stages each listed file under its own identity and reads no registry', async () => {
    const named = looseStore('somewhere/else/store.db', 'unregistered-a', 'Unregistered A');
    const unnamed = looseStore('old/cmos/db/cmos.sqlite', 'unregistered-b');
    register('registered', 'Registered', path.join(root, 'absent'));
    const before = digestTree(config);

    const result = await captureStores({
      storeFiles: [named, unnamed],
      scratch,
      timeoutMs: 75,
      configRoot: config,
    });
    expect(result.registered).toBe(2);
    expect(result.skipped).toEqual([]);
    expect(result.stores.map(({ projectId, name }) => [projectId, name])).toEqual([
      ['unregistered-a', 'Unregistered A'],
      ['unregistered-b', 'unregistered-b'],
    ]);
    expect(result.stores[0].corpus.decisions).toMatchObject([
      { id: 1, decision_text: 'Decision of somewhere/else/store.db' },
    ]);
    expect(digestTree(config)).toEqual(before);
  });

  it('skips a second copy of a staged store, a store without an id and one without an index', async () => {
    const first = looseStore('one/store.sqlite', 'same-id', 'First');
    const copy = looseStore('backup/store.sqlite', 'same-id', 'A backup of the first');
    const anonymous = looseStore('anonymous/store.sqlite', null);
    const unindexed = looseStore('unindexed/store.sqlite', 'no-index', undefined, false);
    const absent = path.join(root, 'absent/store.sqlite');

    const result = await captureStores({
      storeFiles: [first, copy, anonymous, unindexed, absent],
      scratch,
      timeoutMs: 75,
    });
    expect(result.registered).toBe(5);
    expect(result.stores.map(({ name }) => name)).toEqual(['First']);
    // A listed file's path is private, so a skipped one is named by its place in the list.
    expect(result.skipped).toEqual([
      { projectId: null, name: 'Listed store 2', reason: 'duplicate-project-id' },
      { projectId: null, name: 'Listed store 3', reason: 'missing-project-id' },
      { projectId: null, name: 'Listed store 4', reason: 'unsupported-schema' },
      { projectId: null, name: 'Listed store 5', reason: 'missing' },
    ]);
    expect(JSON.stringify(result.skipped)).not.toContain(root);
  });

  it('needs exactly one of a registry and a store list', async () => {
    const file = looseStore('one/store.sqlite', 'listed');
    await expect(captureStores({ scratch, timeoutMs: 75 })).rejects.toThrow(/either a registry/);
    await expect(
      captureStores({ registry, storeFiles: [file], scratch, timeoutMs: 75 })
    ).rejects.toThrow(/either a registry/);
    await expect(captureStores({ storeFiles: [], scratch, timeoutMs: 75 })).rejects.toThrow(
      /store list is empty/
    );
  });

  it('still refuses a scratch directory under the protected config', async () => {
    const file = looseStore('one/store.sqlite', 'listed');
    const inside = path.join(config, 'scratch');
    fs.mkdirSync(inside);
    await expect(
      captureStores({ storeFiles: [file], scratch: inside, timeoutMs: 75, configRoot: config })
    ).rejects.toThrow(/outside the protected config/);
  });
});
