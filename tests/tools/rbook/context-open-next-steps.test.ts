// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Proves context and onboarding show open next-step rows after normal session writes.
// ABOUTME: Historical context arrays and legacy table layouts remain readable.

import Database from 'better-sqlite3';
import { buildMissionProtocolContext, executeMissionProtocolTool } from '../../../src/index';
import { createSeededRbookProject, type SeededRbookProject } from '../../helpers/seedRbookDb';
import {
  formatContextViewForLLM,
  rbookContextView,
} from '../../../src/tools/rbook/rbook-context-view';
import { rbookAgentOnboard } from '../../../src/tools/rbook/rbook-agent-onboard';
import { rbookSession } from '../../../src/tools/rbook/rbook-session';
import { rbookNextSteps } from '../../../src/tools/rbook/rbook-next-steps';
import { utcDay } from '../../../src/tools/rbook/next-step-dates';
import { ANSWER_CHAR_CAP, callText } from '../../../src/tools/rbook/answer-page';

let project: SeededRbookProject;
beforeEach(async () => {
  project = await createSeededRbookProject({}, 'rbook-open-context-');
});
afterEach(async () => {
  await project.cleanup();
});

it.each(['context view', 'onboarding'])(
  '%s shows a capture still open and omits a completed row left in the context document',
  async (surface) => {
    const { projectRoot, dbPath } = project;
    const open = 'Alpha stays open';
    const closed = 'Bravo was completed';
    const captured = await rbookSession({
      action: 'capture',
      category: 'next-step',
      content: open,
      projectRoot,
    });
    expect(captured.success).toBe(true);
    const { sessionId, nextStepId } = captured.data as { sessionId: string; nextStepId: number };
    const session = await rbookSession({
      action: 'complete',
      sessionId,
      summary: 'Close the session with a second recorded step.',
      nextSteps: [closed],
      projectRoot,
    });
    expect(session.success).toBe(true);
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const row = db.prepare('SELECT id FROM next_steps WHERE content = ?').get(closed) as {
      id: number;
    };
    db.close();
    const completed = await rbookNextSteps({
      nextStepAction: 'complete',
      nextStepIds: [row.id],
      projectRoot,
    });
    expect(completed.data?.affected).toBe(1);

    const list = await rbookNextSteps({ nextStepAction: 'list', projectRoot });
    expect(list.data?.totalCount).toBe(1);
    const line = `n:${nextStepId} ${open}`;
    if (surface === 'onboarding') {
      const onboard = await rbookAgentOnboard({ projectRoot });
      expect(onboard.data?.nextSteps).toEqual([line]);
    } else {
      const compact = await rbookContextView({ projectRoot });
      const full = await rbookContextView({ projectRoot, compact: false });
      expect(JSON.stringify(full.data?.projectContext?.content)).toContain(closed);
      expect(compact.data?.compact?.totals.nextSteps).toBe(list.data?.totalCount);
      expect(compact.data?.compact?.pendingNextSteps).toEqual([line]);
      expect(full.data?.aggregated.nextSteps).toEqual([line]);
    }
  }
);

it('shows pending and carried rows from a legacy table when the context list is empty', async () => {
  const { projectRoot, dbPath } = project;
  const db = new Database(dbPath, { fileMustExist: true });
  db.exec(`
    DROP TABLE next_steps;
    CREATE TABLE next_steps (
      id INTEGER PRIMARY KEY, content TEXT, status TEXT, created_at TEXT, sprint_id TEXT,
      carried_to_sprint TEXT, mission_id TEXT
    );
  `);
  const insert = db.prepare(
    'INSERT INTO next_steps (id, content, status, created_at) VALUES (?,?,?,?)'
  );
  insert.run(1, 'Earlier pending row', 'pending', new Date(Date.now() - 1_000).toISOString());
  insert.run(2, 'Newer carried row', 'carried', new Date().toISOString());
  insert.run(3, 'Dropped row', 'dropped', new Date().toISOString());
  db.close();

  const compact = await rbookContextView({ projectRoot, pageSize: 2 });
  const onboard = await rbookAgentOnboard({ projectRoot });
  const open = ['n:2 Newer carried row', 'n:1 Earlier pending row'];
  expect(compact.data?.compact).toMatchObject({
    pendingNextSteps: open,
    totals: { nextSteps: 2 },
  });
  expect(onboard.data?.nextSteps).toEqual(open);
});

it('shares the waiting, foreign and spun-out exclusions with the digest', async () => {
  const { projectRoot, dbPath } = project;
  const db = new Database(dbPath, { fileMustExist: true });
  const now = Date.now();
  const insert = db.prepare(
    `INSERT INTO next_steps (id, content, status, created_at, resolved_at, project_id)
     VALUES (?, ?, 'pending', ?, ?, ?)`
  );
  const created = new Date(now).toISOString();
  insert.run(1, 'Open local follow-up', created, null, null);
  insert.run(2, 'Waiting follow-up', created, utcDay(now + 86_400_000), null);
  insert.run(3, 'Foreign follow-up', created, null, 'foreign-store');
  insert.run(4, 'Spun-out follow-up', created, null, null);
  insert.run(5, 'Due follow-up', created, utcDay(now - 86_400_000), null);
  db.prepare('INSERT INTO metadata(key, value) VALUES(?, ?)').run(
    'spin_out_row:next-step:4',
    JSON.stringify({
      operationId: 'transfer',
      sourceProjectId: 'test-project',
      sourceRoot: projectRoot,
      sourceId: 4,
      targetProjectId: 'destination',
      targetRoot: '/destination',
      targetId: 1,
    })
  );
  db.close();

  const compact = await rbookContextView({ projectRoot, pageSize: 2 });
  const onboard = await rbookAgentOnboard({ projectRoot });
  const open = ['n:5 Due follow-up', 'n:1 Open local follow-up'];
  expect(compact.data?.compact).toMatchObject({
    pendingNextSteps: open,
    totals: { nextSteps: 2 },
  });
  expect(onboard.data?.nextSteps).toEqual(open);
});

it('caps a wide compact request without skipping steps or losing the whole constraint from the full view', async () => {
  const { projectRoot, dbPath } = project;
  const db = new Database(dbPath);
  const constraint = 'Restore the full document when needed. '.repeat(850).trim();
  const context = db.prepare("SELECT content FROM contexts WHERE id = 'master_context'").get() as {
    content: string;
  };
  db.prepare("UPDATE contexts SET content = ? WHERE id = 'master_context'").run(
    JSON.stringify({ ...JSON.parse(context.content), constraints: [constraint] })
  );
  const step = db.prepare(
    "INSERT INTO next_steps (content, status, created_at) VALUES (?, 'pending', datetime('now'))"
  );
  for (let id = 1; id <= 100; id++) step.run(`Step ${id} ${'content '.repeat(40)}`);
  db.close();

  let page: number | null = 1;
  let pageSize = 100;
  const ids: number[] = [];
  while (page !== null) {
    const compact = await rbookContextView({ projectRoot, page, pageSize });
    expect(compact.success).toBe(true);
    expect(
      JSON.stringify(compact).length + formatContextViewForLLM(compact, projectRoot).length
    ).toBeLessThan(ANSWER_CHAR_CAP);
    const data = compact.data!.compact!;
    expect(data.page).toBe(page);
    if (page === 1) {
      expect(data.activeConstraints[0]).toMatch(/…$/);
      pageSize = data.pageSize;
      expect(data.nextPageCall).toContain(`pageSize=${pageSize}`);
    }
    ids.push(...data.pendingNextSteps.map((row) => Number(/^n:(\d+)/.exec(row)?.[1])));
    page = data.nextPage;
  }
  expect(ids).toEqual(Array.from({ length: 100 }, (_, index) => 100 - index));
  const full = await rbookContextView({ projectRoot, compact: false });
  expect(full.data?.masterContext?.content.constraints).toEqual([constraint]);
});

it('returns a bounded refusal if fixed compact metadata alone exceeds the page budget', async () => {
  const { projectRoot, dbPath } = project;
  const db = new Database(dbPath);
  const current = db.prepare("SELECT content FROM contexts WHERE id = 'project_context'").get() as {
    content: string;
  };
  db.prepare("UPDATE contexts SET content = ? WHERE id = 'project_context'").run(
    JSON.stringify({ ...JSON.parse(current.content), active_mission: 'm'.repeat(30_000) })
  );
  db.close();

  const result = await rbookContextView({ projectRoot });
  expect(result.error).toMatchObject({ code: 'INVALID_PARAMETER', field: 'compact' });
  expect(result.error?.message).toContain('compact=false');
  expect(
    JSON.stringify(result).length + formatContextViewForLLM(result, projectRoot).length
  ).toBeLessThan(ANSWER_CHAR_CAP);
});

it('renders a whole-row call pinned to the project that supplied the preview', async () => {
  const { projectRoot, dbPath } = project;
  const db = new Database(dbPath);
  db.prepare(
    "INSERT INTO next_steps (content, status, created_at) VALUES ('Read this project row', 'pending', datetime('now'))"
  ).run();
  db.close();
  const context = await buildMissionProtocolContext();
  const view = await executeMissionProtocolTool(
    'rbook_context',
    { action: 'view', projectRoot },
    context
  );
  const read = { action: 'next_steps', nextStepAction: 'show', nextStepIds: [1], projectRoot };
  const text = view.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
  expect(text).toContain(callText('rbook_context', read));
  const whole = await executeMissionProtocolTool('rbook_context', read, context);
  expect(whole.structuredContent).toMatchObject({
    success: true,
    data: { projectRoot, items: [{ id: 1, content: 'Read this project row' }] },
  });
});
