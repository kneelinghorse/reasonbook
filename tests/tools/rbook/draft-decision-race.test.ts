// SPDX-License-Identifier: Apache-2.0
// ABOUTME: A draft's answer can change while a decision waits for the project writer.
// ABOUTME: Neither an insert nor a retry may settle revisions or correct a decision on old evidence.

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { withCodexRequest } from '../../../src/codex-request-context';
import { buildMissionProtocolContext, executeMissionProtocolTool } from '../../../src/index';
import { onStop, prepareOffer } from '../../../src/cli/drafts-hook';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import * as approval from '../../../src/tools/rbook/draft-approval';
import {
  bindWindow,
  openDraftRuntime,
  retainDeclines,
} from '../../../src/tools/rbook/draft-runtime';
import {
  noteMissedDraftTurn,
  replayMissedDraftTurns,
} from '../../../src/tools/rbook/draft-runtime-loss';
import { draftTurnOrder, recordShowingTurn } from '../../../src/tools/rbook/draft-runtime-turns';
import { harnessSessionHash } from '../../../src/tools/rbook/harness-session';
import { rbookDecisions } from '../../../src/tools/rbook/rbook-decisions';
import * as owners from '../../../src/tools/rbook/session-owner';
import { seedRbookDb } from '../../helpers/seedRbookDb';
import { holdStore } from '../../helpers/store-lock-holder';

const session = 'decision-race';
const hash = harnessSessionHash(session);
const original =
  'Store project decisions as one JSON file per decision, because diffs stay readable.';
const revised = original.slice(0, -1) + ' and merge cleanly.';
let saved: NodeJS.ProcessEnv;
let tmp: string;
let projectRoot: string;
let dbPath: string;

beforeEach(() => {
  saved = { ...process.env };
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.RBOOK_AGENT_ROLE;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-decision-race-'));
  process.env.RBOOK_CONFIG_DIR = path.join(tmp, 'config');
  projectRoot = path.join(tmp, 'project');
  dbPath = seedRbookDb(projectRoot, { projectName: session });
  RbookDetector.resetInstance();
  owners.setExternalSessionOwner(session);
});

afterEach(() => {
  jest.restoreAllMocks();
  owners.setExternalSessionOwner(null);
  process.env = saved;
  RbookDetector.resetInstance();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function state() {
  const db = new Database(dbPath, { readonly: true });
  try {
    return {
      decisions: db.prepare('SELECT * FROM strategic_decisions ORDER BY id').all(),
      proposals: db.prepare('SELECT * FROM proposals ORDER BY id').all(),
    };
  } finally {
    db.close();
  }
}

async function setup(duplicate: boolean, late = false, target = 2, question?: string) {
  const direct = (content: string) => rbookDecisions({ action: 'record', projectRoot, content });
  expect((await direct('Keep every decision in one document.')).data).toMatchObject({
    decisionId: 1,
  });
  const text = target === 1 ? original : revised;
  if (duplicate) expect((await direct(text)).data).toMatchObject({ decisionId: 2 });

  const at = Date.now();
  const options = { dbPath, rawSessionId: session, env: process.env, deadlineAtMs: at + 60_000 };
  const shown = at - (late ? 3 * 60 * 60 * 1000 : 1);
  function showAndAnswer(text: string, now: number, answeredAt: number, message = 'yes') {
    expect(onStop({ ...options, reply: `Would record: ${text}`, now }).created).toBe(1);
    const offer = prepareOffer({ ...options, message, now: answeredAt });
    offer.commit();
    return offer.reply;
  }
  expect(showAndAnswer(original, shown - 2, shown - 1)).toBe('approval');
  expect(showAndAnswer(revised, shown, at, question)).toBe(
    question ? 'question' : late ? 'other' : 'approval'
  );
  const before = state();
  expect(before.proposals).toMatchObject([
    { outcome: 'pending', replaced_by: 2 },
    { outcome: 'pending', record_id: null },
  ]);
  const record = () =>
    rbookDecisions({
      action: 'record',
      projectRoot,
      fromDraft: 'P' + target,
      supersedes: [1],
      ...(duplicate ? { content: text } : {}),
    });
  return { at, before, record };
}

describe.each(['insert', 'duplicate'])('%s with supersedes', (route) => {
  describe.each([false, true])('a mislabeled question (late=%s)', (late) => {
    it.each([999, 1000, 1001])('cannot correct or settle at length %i', async (length) => {
      const question = ('Should I use the first one? ' + 'Please explain why. '.repeat(50)).slice(
        0,
        length
      );
      const { before, record } = await setup(route === 'duplicate', late, 2, question);
      const runtime = openDraftRuntime(dbPath, process.env)!;
      try {
        const result = runtime.db
          .prepare(
            "UPDATE excerpts SET reply='other' WHERE draft_id=2 AND reply='question' AND length(message)=?"
          )
          .run(Math.min(1000, length));
        expect(result.changes).toBe(1);
      } finally {
        runtime.close();
      }
      expect((await record()).error?.code).toBe('APPROVAL_REQUIRED');
      expect(state()).toEqual(before);
    });
  });

  it.each([
    [false, 'no'],
    [true, 'no'],
    [false, 'Should I use the first one?'],
    [true, 'Should I use the first one?'],
  ] as const)(
    'a mislabeled refusal cannot settle a revision (late=%s, %s)',
    async (late, words) => {
      const { before, record } = await setup(route === 'duplicate', late);
      const runtime = openDraftRuntime(dbPath, process.env)!;
      try {
        runtime.db
          .prepare("UPDATE excerpts SET reply='other', message=? WHERE draft_id=2")
          .run(words);
      } finally {
        runtime.close();
      }
      expect((await record()).error?.code).toBe('APPROVAL_REQUIRED');
      expect(state()).toEqual(before);
    }
  );

  it.each([1, 2])('honors a decline on the other revision before settling P%i', async (target) => {
    const { record, at } = await setup(route === 'duplicate', false, target);
    const options = {
      dbPath,
      rawSessionId: session,
      env: process.env,
      deadlineAtMs: Date.now() + 10000,
    };
    onStop({
      ...options,
      reply: 'Would record: ' + (target === 1 ? revised : original),
      now: at + 1,
    });
    const settle = approval.settlePendingDeclines;
    let declined = false;
    jest.spyOn(approval, 'settlePendingDeclines').mockImplementationOnce((client, env) => {
      settle(client, env);
      const offer = prepareOffer({ ...options, now: at + 2, message: 'no' });
      offer.commit();
      declined = offer.reply === 'decline' && client.inWriteTransaction;
    });
    const result = await record();
    expect(declined).toBe(true);
    expect(result.success).toBe(true);
    expect(state().proposals[2 - target]).toMatchObject({ outcome: 'declined', record_id: null });
  });

  it.each(['no', 'I approve this decision: ' + revised, 'Only the first layout.'])(
    'an approval class contradicted by its words cannot attest P1 (%s)',
    async (words) => {
      const { before, record } = await setup(route === 'duplicate', false, 1);
      const runtime = openDraftRuntime(dbPath, process.env)!;
      try {
        runtime.db.prepare('UPDATE excerpts SET message=? WHERE draft_id=1').run(words);
      } finally {
        runtime.close();
      }
      expect((await record()).error?.code).toBe('APPROVAL_REQUIRED');
      expect(state()).toEqual(before);
    }
  );

  it.each([
    'words',
    'class',
    'same yes in a later turn',
    'decline',
    'replayed Stop after late yes',
    'unreadable marker',
    'exclusive lock',
    'readable under a reserved lock',
  ])('rechecks after pending declines under the project lock: %s', async (change) => {
    const duplicate = route === 'duplicate';
    const { at, before, record } = await setup(
      duplicate,
      change === 'replayed Stop after late yes'
    );
    const runtime = openDraftRuntime(dbPath, process.env)!;
    try {
      // Interleave a real runtime writer after the ordinary decline sweep. A second check
      // before taking the project lock would miss every one of these changes.
      let injected = false;
      const settle = approval.settlePendingDeclines;
      jest.spyOn(approval, 'settlePendingDeclines').mockImplementationOnce((client, env) => {
        settle(client, env);
        const sequence = draftTurnOrder();
        switch (change) {
          case 'words':
            runtime.db.exec("UPDATE excerpts SET message='approved' WHERE draft_id=2");
            break;
          case 'class':
            runtime.db.exec("UPDATE excerpts SET reply='other' WHERE draft_id=2");
            break;
          case 'same yes in a later turn':
            bindWindow(runtime, hash, [2], 'yes', 'approval', at, [], sequence);
            recordShowingTurn(runtime, hash, { at, sequence }, null);
            break;
          case 'decline':
            retainDeclines(runtime, [2], at);
            break;
          case 'replayed Stop after late yes':
            noteMissedDraftTurn(dbPath, env, hash, at, 'stop', sequence);
            replayMissedDraftTurns(runtime);
            break;
          case 'unreadable marker':
            fs.mkdirSync(runtime.lossDirectory, { recursive: true });
            fs.writeFileSync(path.join(runtime.lossDirectory, `${randomUUID()}.json`), '{');
            break;
          case 'exclusive lock':
            runtime.db.exec('BEGIN EXCLUSIVE');
            break;
          case 'readable under a reserved lock':
            runtime.db.exec('BEGIN IMMEDIATE');
            break;
        }
        injected = client.inWriteTransaction;
      });
      const result = await record();
      expect(injected).toBe(true);
      if (change === 'readable under a reserved lock') {
        // A runtime writer would deadlock here. A reader can complete the original correction.
        expect(result.data).toMatchObject({
          decisionId: 2,
          materialization: duplicate ? 'existing' : 'materialized',
        });
        const after = state();
        expect(after.proposals).toMatchObject([
          { outcome: 'replaced' },
          { outcome: duplicate ? 'answered' : 'approved', record_id: 'd:2' },
        ]);
        expect(after.decisions).toMatchObject([
          { status: 'superseded', superseded_by: 2 },
          { approval_words: duplicate ? null : 'yes' },
        ]);
        return;
      }
      expect(result.success).toBe(false);
      if (change === 'decline') expect(result.error?.code).toBe('DRAFT_NOT_PENDING');
      else if (change !== 'exclusive lock' && change !== 'unreadable marker')
        expect(result.error?.code).toBe('APPROVAL_REQUIRED');
      expect(state()).toEqual(before);
    } finally {
      runtime.close();
    }
  });
});

it('cannot quote a reply while another process holds the runtime exclusively', async () => {
  const { before, record } = await setup(false);
  const runtime = openDraftRuntime(dbPath, process.env)!;
  runtime.close();
  const holder = holdStore(runtime.path, { afterMarkerMs: 30_000 });
  try {
    await holder.held;
    expect(await record()).toMatchObject({
      success: false,
      error: { code: 'APPROVAL_REQUIRED', message: expect.stringContaining('unavailable') },
    });
    expect(state()).toEqual(before);
  } finally {
    await holder.stop();
  }
  expect((await record()).success).toBe(true);
});

it.each(['owner lookup', 'writer owner', 'transaction'])(
  'Codex returns the refusal despite an exclusive runtime lock at %s',
  async (step) => {
    owners.setExternalSessionOwner(null);
    const options = {
      dbPath,
      rawSessionId: session,
      env: process.env,
      deadlineAtMs: Date.now() + 10000,
    };
    onStop({ ...options, reply: 'Would record: ' + original });
    prepareOffer({ ...options, message: 'yes' }).commit();
    const before = state();
    const runtime = openDraftRuntime(dbPath, process.env)!;
    try {
      const lock = () => runtime.db.exec('BEGIN EXCLUSIVE');
      if (step === 'owner lookup') lock();
      else if (step === 'writer owner') {
        const resolve = owners.resolveCallerSession;
        jest.spyOn(owners, 'resolveCallerSession').mockImplementationOnce((client, options) => {
          lock();
          return resolve(client, options);
        });
      } else {
        const settle = approval.settlePendingDeclines;
        jest.spyOn(approval, 'settlePendingDeclines').mockImplementationOnce((client, env) => {
          settle(client, env);
          lock();
        });
      }
      const result = await withCodexRequest(
        {
          'x-codex-turn-metadata': {},
          sessionId: session,
          'codex/sandbox-state-meta': { sandboxCwd: pathToFileURL(projectRoot).href },
        },
        () => rbookDecisions({ action: 'record', projectRoot, fromDraft: 'P1' })
      );
      expect(result.error).toMatchObject({
        code: 'APPROVAL_REQUIRED',
        message: expect.stringContaining('unavailable'),
      });
      expect(state()).toEqual(before);
    } finally {
      runtime.close();
    }
  }
);

it.each(['declined', 'approved', 'replaced'])(
  'a Codex runtime lock cannot hide an already %s draft',
  async (outcome) => {
    const options = {
      dbPath,
      rawSessionId: session,
      env: process.env,
      deadlineAtMs: Date.now() + 10000,
    };
    onStop({ ...options, reply: 'Would record: ' + original });
    if (outcome === 'replaced') onStop({ ...options, reply: 'Would record: ' + revised });
    else prepareOffer({ ...options, message: outcome === 'approved' ? 'yes' : 'no' }).commit();
    if (outcome === 'approved')
      expect(
        (await rbookDecisions({ action: 'record', projectRoot, fromDraft: 'P1' })).success
      ).toBe(true);
    expect(state().proposals[0]).toMatchObject({ outcome });
    owners.setExternalSessionOwner(null);
    const context = await buildMissionProtocolContext();
    const runtime = openDraftRuntime(dbPath, process.env)!;
    try {
      runtime.db.exec('BEGIN EXCLUSIVE');
      const result = await withCodexRequest(
        {
          'x-codex-turn-metadata': {},
          sessionId: session,
          'codex/sandbox-state-meta': { sandboxCwd: pathToFileURL(projectRoot).href },
        },
        () =>
          executeMissionProtocolTool(
            'rbook_decisions',
            { action: 'record', projectRoot, fromDraft: 'P1' },
            context
          )
      );
      expect(result.structuredContent).toMatchObject({
        success: false,
        error: { code: 'DRAFT_NOT_PENDING', message: expect.stringContaining(outcome) },
      });
      expect(JSON.stringify(result.structuredContent)).not.toMatch(
        /expired|Record the revision instead/
      );
    } finally {
      runtime.close();
    }
  }
);
