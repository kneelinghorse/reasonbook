// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Fault injection must never hide source work without its original verified destination.
// ABOUTME: Identity aliases, altered proof and ignored source writes remain explicit retry conflicts.
import { LEGACY } from '../../../src/intelligence/legacy-compat';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, renameSync, unlinkSync, linkSync } from 'fs';
import os from 'os';
import path from 'path';
import { seedRbookDb } from '../../helpers/seedRbookDb';
import { ProjectGraphRegistry } from '../../../src/intelligence/project-graph-registry';
import { rbookDecisionsShow } from '../../../src/tools/rbook/rbook-decisions-show';
import { spinOut } from '../../../src/tools/rbook/spin-out';
import * as spinOutMapping from '../../../src/tools/rbook/spin-out-mapping';
let dir: string, source: string, target: string;
let previousConfig: string | undefined;
const file = (root: string) => path.join(root, 'rbook/db/rbook.sqlite');
function dbUse<T>(root: string, fn: (db: Database.Database) => T): T {
  const db = new Database(file(root));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const mutate = (root: string, sql: string) => dbUse(root, (db) => db.exec(sql));
const rows = (root: string, sql: string) => dbUse(root, (db) => db.prepare(sql).all());
const run = () => spinOut({ from: source, to: target, missionIds: ['m1', 'm2'], apply: true });
beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'spin-out-durability-'));
  source = path.join(dir, 'source');
  target = path.join(dir, 'target');
  previousConfig = process.env.RBOOK_CONFIG_DIR;
  process.env.RBOOK_CONFIG_DIR = path.join(dir, 'config');
  ProjectGraphRegistry.resetInstance();
  seedRbookDb(source, { projectId: 'source', owner: 'operator', slug: 'umbrella' });
  seedRbookDb(target, { projectId: 'target' });
  const registry = await ProjectGraphRegistry.create();
  registry.register({ project_id: 'source', store_path: source, name: 'Source' });
  const created = new Date(Date.now() - 60000).toISOString();
  dbUse(source, (db) => {
    db.prepare(
      "INSERT INTO missions(id,name,status,created_at) VALUES('m1','One','Queued',?),('m2','Two','Queued',?)"
    ).run(created, created);
    db.exec("INSERT INTO mission_dependencies(from_id,to_id,type) VALUES('m1','m2','Requires')");
    db.prepare(
      "INSERT INTO strategic_decisions(id,context_id,decision_text,mission_id,created_at) VALUES(1,'master_context','Earlier','m1',?)"
    ).run(created);
    db.prepare(
      "INSERT INTO learnings(id,content,mission_id,created_at) VALUES(2,'Decision #1 helps','m1',?)"
    ).run(new Date(Date.now() - 30000).toISOString());
    db.prepare(
      "INSERT INTO next_steps(id,content,mission_id,created_at) VALUES(3,'Later','m1',?)"
    ).run(created);
  });
});
afterEach(() => {
  ProjectGraphRegistry.resetInstance();
  if (previousConfig === undefined) delete process.env.RBOOK_CONFIG_DIR;
  else process.env.RBOOK_CONFIG_DIR = previousConfig;
  rmSync(dir, { recursive: true, force: true });
});
async function pending(): Promise<void> {
  mutate(
    source,
    "CREATE TRIGGER fail_source BEFORE INSERT ON session_events BEGIN SELECT RAISE(ABORT,'pending test'); END"
  );
  expect((await run()).success).toBe(false);
  expect(rows(target, 'SELECT id FROM missions')).toHaveLength(2);
  mutate(source, 'DROP TRIGGER fail_source');
}
function originalSource(): void {
  expect(rows(source, 'SELECT status FROM missions ORDER BY id')).toEqual([
    { status: 'Queued' },
    { status: 'Queued' },
  ]);
  expect(rows(source, "SELECT action FROM session_events WHERE action='drop'")).toEqual([]);
  expect(rows(source, "SELECT key FROM metadata WHERE key GLOB 'spin_out_row:*'")).toEqual([]);
}
it.each([
  ['mission metadata', 'BEFORE UPDATE OF metadata ON missions'],
  ['decision archive', 'BEFORE UPDATE OF status ON strategic_decisions'],
  ['learning archive', 'BEFORE UPDATE OF status ON learnings'],
  ['next-step drop', 'BEFORE UPDATE OF status ON next_steps'],
  ['source pointer', "BEFORE INSERT ON metadata WHEN NEW.key GLOB 'spin_out_row:*'"],
  [
    'final operation',
    "BEFORE UPDATE OF value ON metadata WHEN NEW.key GLOB 'spin_out_operation:*' AND json_extract(NEW.value,'$.phase')='marked'",
  ],
] as const)(
  'rolls back every source write when %s is silently ignored, then resumes once',
  async (_name, trigger) => {
    mutate(source, `CREATE TRIGGER fail_source ${trigger} BEGIN SELECT RAISE(IGNORE); END`);
    const result = await run();
    expect(result.success).toBe(false);
    originalSource();
    expect(rows(target, 'SELECT id FROM missions')).toHaveLength(2);
    mutate(source, 'DROP TRIGGER fail_source');
    expect((await run()).success).toBe(true);
    expect(rows(target, 'SELECT id FROM missions')).toHaveLength(2);
  }
);
it.each(['source', 'target'])(
  'refuses replacement of the %s physical database on pending retry',
  async (side) => {
    await pending();
    const root = side === 'source' ? source : target;
    const replacement = path.join(dir, 'replacement.sqlite');
    const db = new Database(file(root), { readonly: true });
    try {
      await db.backup(replacement);
    } finally {
      db.close();
    }
    renameSync(replacement, file(root));
    expect((await run()).success).toBe(false);
    originalSource();
    expect(rows(target, 'SELECT id FROM missions')).toHaveLength(2);
  }
);
it('refuses different roots that alias the same database inode before copying', async () => {
  unlinkSync(file(target));
  linkSync(file(source), file(target));
  const result = await run();
  expect(result.success).toBe(false);
  expect(result.error?.message).toMatch(/different canonical.*physical/);
  originalSource();
});
it.each([
  ['missing canonical identity', "DELETE FROM metadata WHERE key='project_id'"],
  ['failed canonical query', 'ALTER TABLE metadata RENAME COLUMN value TO unavailable'],
] as const)('refuses %s before copying', async (_name, sql) => {
  mutate(target, sql);
  expect((await run()).success).toBe(false);
  expect(rows(target, 'SELECT id FROM missions')).toEqual([]);
  originalSource();
});
it('refuses a source registry entry that resolves to a different physical database', async () => {
  const registry = new Database(ProjectGraphRegistry.getInstance().path);
  try {
    registry.prepare("UPDATE projects SET store_path=? WHERE project_id='source'").run(target);
  } finally {
    registry.close();
  }
  expect((await run()).success).toBe(false);
  expect(rows(target, 'SELECT id FROM missions')).toEqual([]);
  originalSource();
});
it.each([
  ['dependency deletion', 'DELETE FROM mission_dependencies'],
  ['link deletion', 'DELETE FROM record_links'],
  [
    'extra dependency',
    "INSERT INTO mission_dependencies(from_id,to_id,type) VALUES('m2','m1','Blocks')",
  ],
] as const)('refuses committed target %s without recreating it', async (_name, sql) => {
  await pending();
  mutate(target, sql);
  const before = [
    rows(target, 'SELECT * FROM mission_dependencies'),
    rows(target, 'SELECT * FROM record_links'),
  ];
  expect((await run()).success).toBe(false);
  originalSource();
  expect([
    rows(target, 'SELECT * FROM mission_dependencies'),
    rows(target, 'SELECT * FROM record_links'),
  ]).toEqual(before);
});
it('does not count later linked records as part of a completed unchanged operation', async () => {
  const first = await run();
  expect(first.error).toBeUndefined();
  const fresh = new Date().toISOString();
  dbUse(source, (db) =>
    db
      .prepare(
        "INSERT INTO next_steps(content,mission_id,created_at,project_id,stable_event_id,occurred_at,origin_seq,event_type,schema_version) VALUES('new work','m1',?,'source','later-work',?,9999,'next_step_created',1)"
      )
      .run(fresh, Date.now())
  );
  const second = await run();
  expect(second.error).toBeUndefined();
  expect(second.data).toMatchObject({ unchanged: true, counts: first.data!.counts });
  const preview = await spinOut({
    from: source,
    to: target,
    missionIds: ['m1', 'm2'],
    apply: false,
  });
  expect(preview.data?.counts).toEqual(first.data!.counts);
  expect(rows(target, 'SELECT id FROM next_steps')).toHaveLength(1);
});
it('rejects a dependency trigger that deletes the copied edge before its proof is sealed', async () => {
  mutate(
    target,
    'CREATE TRIGGER delete_edge AFTER INSERT ON mission_dependencies BEGIN DELETE FROM mission_dependencies WHERE from_id=NEW.from_id AND to_id=NEW.to_id; END'
  );
  const result = await run();
  expect(result.success).toBe(false);
  expect(result.error?.message).toMatch(/dependency payload/);
  originalSource();
  expect(rows(target, 'SELECT id FROM missions')).toEqual([]);
});
it('uses the declared source owner/project address without inventing a target-local citation', async () => {
  const result = await run();
  expect(result.error).toBeUndefined();
  const evidence = rows(target, 'SELECT evidence FROM strategic_decisions') as {
    evidence: string;
  }[];
  expect(JSON.parse(evidence[0].evidence)).toContainEqual({
    type: LEGACY.evidenceType,
    id: 'rbook://operator/umbrella#decision-1',
  });
});

it('moves a builds-on link with its target and qualifies links to decisions left behind', async () => {
  const evidence = [
    { type: 'decision', id: '1' },
    { type: 'decision', id: '5' },
    { type: 'decision', id: '1e0' },
    { type: 'decision-source', id: 'rbook://operator/archive#decision-4' },
  ];
  dbUse(source, (db) => {
    const insert = db.prepare(
      "INSERT INTO strategic_decisions(id,context_id,decision_text,mission_id,created_at,evidence) VALUES(?,'master_context',?,?,?,?)"
    );
    insert.run(5, 'Remains in the source', null, new Date(Date.now() - 45_000).toISOString(), null);
    insert.run(
      9,
      'Build on the earlier choices',
      'm1',
      new Date(Date.now() - 15_000).toISOString(),
      JSON.stringify(evidence)
    );
  });
  mutate(
    target,
    "INSERT INTO strategic_decisions(id,context_id,decision_text,created_at) VALUES(1,'master_context','Unrelated occupied id',datetime('now')),(5,'master_context','Other unrelated occupied id',datetime('now'))"
  );

  const result = await run();
  expect(result.error).toBeUndefined();
  const copied = rows(
    target,
    "SELECT id,evidence,superseded_by FROM strategic_decisions WHERE decision_text='Build on the earlier choices'"
  ) as { id: number; evidence: string; superseded_by: number | null }[];
  expect(copied).toHaveLength(1);
  expect(JSON.parse(copied[0].evidence)).toEqual([
    { type: 'decision', id: '6' },
    { type: 'decision-source', id: 'rbook://operator/umbrella#decision-5' },
    evidence[2],
    evidence[3],
    {
      type: LEGACY.evidenceType,
      id: 'rbook://operator/umbrella#decision-9',
      decisionEvidenceMapped: result.data?.operationId,
    },
  ]);
  expect(
    rows(target, 'SELECT id,superseded_by FROM strategic_decisions WHERE id >= 6 ORDER BY id')
  ).toEqual([
    { id: 6, superseded_by: null },
    { id: copied[0].id, superseded_by: null },
  ]);
  expect(rows(source, 'SELECT id,status FROM strategic_decisions WHERE id=5')).toEqual([
    { id: 5, status: 'active' },
  ]);
  expect(await rbookDecisionsShow({ projectRoot: target, decisionId: copied[0].id })).toMatchObject(
    {
      success: true,
      data: { buildsOn: [{ id: 6 }] },
    }
  );
});

it('finishes an earlier reserved copy using its committed evidence and original target proof', async () => {
  mutate(
    source,
    `INSERT INTO strategic_decisions(id,context_id,decision_text,mission_id,created_at,evidence)
     VALUES(9,'master_context','Build on the earlier choice','m1',datetime('now'),'[{"type":"decision","id":"1"}]')`
  );
  mutate(
    target,
    "INSERT INTO strategic_decisions(id,context_id,decision_text,created_at) VALUES(1,'master_context','Unrelated earlier target',datetime('now','-2 minutes'))"
  );
  const mapSpinOutRows = spinOutMapping.mapSpinOutRows;
  const legacyMapping = jest
    .spyOn(spinOutMapping, 'mapSpinOutRows')
    .mockImplementation((snapshot, mapping, context) =>
      mapSpinOutRows(snapshot, mapping, context, { preserveDecisionEvidence: true })
    );
  try {
    await pending();
  } finally {
    legacyMapping.mockRestore();
  }
  const before = rows(target, 'SELECT id,evidence FROM strategic_decisions ORDER BY id') as {
    id: number;
    evidence: string | null;
  }[];
  expect(before).toEqual([
    { id: 1, evidence: null },
    { id: 2, evidence: expect.any(String) },
    {
      id: 3,
      evidence: JSON.stringify([
        { type: 'decision', id: '1' },
        { type: LEGACY.evidenceType, id: 'rbook://operator/umbrella#decision-9' },
      ]),
    },
  ]);
  originalSource();

  mutate(target, "UPDATE strategic_decisions SET evidence='[]' WHERE id=3");
  const refused = await run();
  expect(refused.error?.message).toMatch(/Committed target rows.*changed; source marking refused/);
  originalSource();
  dbUse(target, (db) =>
    db.prepare('UPDATE strategic_decisions SET evidence=? WHERE id=3').run(before[2].evidence)
  );

  const resumed = await run();
  expect(resumed.error).toBeUndefined();
  expect(resumed.success).toBe(true);
  expect(rows(target, 'SELECT id,evidence FROM strategic_decisions ORDER BY id')).toEqual(before);
  expect(rows(source, 'SELECT status FROM missions ORDER BY id')).toEqual([
    { status: 'Dropped' },
    { status: 'Dropped' },
  ]);

  const legacyDecision = await rbookDecisionsShow({ projectRoot: target, decisionId: 3 });
  const unrelatedDecision = await rbookDecisionsShow({ projectRoot: target, decisionId: 1 });

  const onward = path.join(dir, 'onward');
  seedRbookDb(onward, { projectId: 'onward' });
  ProjectGraphRegistry.getInstance().register({
    project_id: 'target',
    store_path: target,
    name: 'First destination',
  });
  mutate(
    onward,
    "INSERT INTO strategic_decisions(id,context_id,decision_text,created_at) VALUES(1,'master_context','Unrelated onward destination',datetime('now','-3 minutes'))"
  );
  const recopied = await spinOut({
    from: target,
    to: onward,
    missionIds: ['m1', 'm2'],
    decisionIds: [1],
    apply: true,
  });
  expect(recopied.error).toBeUndefined();
  const onwardDecision = rows(
    onward,
    "SELECT id,evidence FROM strategic_decisions WHERE decision_text='Build on the earlier choice'"
  ) as { id: number; evidence: string }[];
  expect(onwardDecision).toHaveLength(1);
  const onwardEvidence = JSON.parse(onwardDecision[0].evidence);
  expect(onwardEvidence).toContainEqual({ type: 'decision', id: '1' });
  expect(onwardEvidence).not.toContainEqual(
    expect.objectContaining({ decisionEvidenceMapped: expect.anything() })
  );
  const onwardShow = await rbookDecisionsShow({
    projectRoot: onward,
    decisionId: onwardDecision[0].id,
  });
  expect(legacyDecision.success).toBe(true);
  expect(legacyDecision.data).not.toHaveProperty('buildsOn');
  expect(unrelatedDecision.success).toBe(true);
  expect(unrelatedDecision.data).not.toHaveProperty('builtOnBy');
  expect(onwardShow.success).toBe(true);
  expect(onwardShow.data).not.toHaveProperty('buildsOn');
});

it('rejects an inherited remap marker after an older client copies the decision again', async () => {
  mutate(
    source,
    `INSERT INTO strategic_decisions(id,context_id,decision_text,mission_id,created_at,evidence)
     VALUES(9,'master_context','Build across versions','m1',datetime('now'),'[{"type":"decision","id":"1"}]')`
  );
  expect((await run()).success).toBe(true);
  const firstShow = await rbookDecisionsShow({ projectRoot: target, decisionId: 2 });
  expect(firstShow.data).toMatchObject({ buildsOn: [{ id: 1 }] });

  const onward = path.join(dir, 'onward');
  seedRbookDb(onward, { projectId: 'onward' });
  ProjectGraphRegistry.getInstance().register({
    project_id: 'target',
    store_path: target,
    name: 'First destination',
  });
  mutate(
    onward,
    "INSERT INTO strategic_decisions(id,context_id,decision_text,created_at) VALUES(1,'master_context','Unrelated older target',datetime('now','-2 minutes'))"
  );
  const mapSpinOutRows = spinOutMapping.mapSpinOutRows;
  const oldClient = jest
    .spyOn(spinOutMapping, 'mapSpinOutRows')
    .mockImplementation((snapshot, mapping, context) =>
      mapSpinOutRows(snapshot, mapping, context, { preserveDecisionEvidence: true })
    );
  try {
    expect(
      (await spinOut({ from: target, to: onward, missionIds: ['m1', 'm2'], apply: true })).success
    ).toBe(true);
  } finally {
    oldClient.mockRestore();
  }

  const onwardShow = await rbookDecisionsShow({ projectRoot: onward, decisionId: 3 });
  expect(onwardShow.success).toBe(true);
  expect(onwardShow.data).not.toHaveProperty('buildsOn');
  expect(onwardShow.data).toHaveProperty('unresolvedBuildsOn', 1);
  const collision = await rbookDecisionsShow({ projectRoot: onward, decisionId: 1 });
  expect(collision.success).toBe(true);
  expect(collision.data).not.toHaveProperty('builtOnBy');
  const historical = await rbookDecisionsShow({ projectRoot: target, decisionId: 2 });
  expect(historical.data).toMatchObject({ buildsOn: [{ id: 1 }] });

  const final = path.join(dir, 'final');
  seedRbookDb(final, { projectId: 'final' });
  ProjectGraphRegistry.getInstance().register({
    project_id: 'onward',
    store_path: onward,
    name: 'Legacy destination',
  });
  const finalCopy = await spinOut({
    from: onward,
    to: final,
    missionIds: ['m1', 'm2'],
    decisionIds: [1],
    apply: true,
  });
  expect(finalCopy.success).toBe(true);
  const finalRow = rows(
    final,
    "SELECT id,evidence FROM strategic_decisions WHERE decision_text='Build across versions'"
  ) as { id: number; evidence: string }[];
  expect(JSON.parse(finalRow[0].evidence)).toContainEqual({ type: 'decision', id: '1' });
  const finalShow = await rbookDecisionsShow({ projectRoot: final, decisionId: finalRow[0].id });
  expect(finalShow.success).toBe(true);
  expect(finalShow.data).not.toHaveProperty('buildsOn');
  expect(finalShow.data).toHaveProperty('unresolvedBuildsOn', 1);
});

it('reports only affected sprints left entirely parked and resolves every provenance entry through the source graph', async () => {
  mutate(
    source,
    "INSERT INTO sprints(id,title,status) VALUES('parked','Parked','Active'),('open','Open','Active'); UPDATE missions SET sprint_id='parked'; INSERT INTO missions(id,name,status,sprint_id) VALUES('m3','Selected elsewhere','Queued','open'),('m4','Stays open','Queued','open')"
  );
  const args = { from: source, to: target, missionIds: ['m1', 'm2', 'm3'] };
  const preview = await spinOut(args);
  expect(preview.error).toBeUndefined();
  expect(preview.data).toMatchObject({
    parkedSprints: [
      { sprintId: 'parked', status: 'Active', missionCount: 2, parkedMissionCount: 2 },
    ],
  });
  const applied = await spinOut({ ...args, apply: true });
  expect(applied.error).toBeUndefined();
  expect(applied.data?.parkedSprints).toEqual(preview.data?.parkedSprints);
  const tables = {
    mission: 'missions',
    decision: 'strategic_decisions',
    learning: 'learnings',
    'next-step': 'next_steps',
  } as const;
  for (const origin of applied.data!.plan!.provenance) {
    const entry = ProjectGraphRegistry.getInstance().get(origin.sourceProjectId);
    expect(entry).toBeDefined();
    const db = new Database(file(entry!.store_path), { readonly: true });
    try {
      expect(
        db.prepare(`SELECT id FROM ${tables[origin.kind]} WHERE id=?`).get(origin.sourceId)
      ).toEqual({ id: origin.sourceId });
    } finally {
      db.close();
    }
  }
  expect(rows(source, 'SELECT status FROM sprints ORDER BY id')).toEqual([
    { status: 'Active' },
    { status: 'Active' },
  ]);
});
