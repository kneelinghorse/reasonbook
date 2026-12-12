// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Checks the prompt actually delivered to the harness against stored offer counts and retained reasons.
// ABOUTME: A failed output or another Stop between preparation and delivery must not consume an unseen line.

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runCli } from '../../src/cli';
import type { CliIo } from '../../src/cli/core';
import { prepareOffer } from '../../src/cli/drafts-hook';
import {
  offerCounts,
  openDraftRuntime,
  recordSessionStart,
  setShown,
} from '../../src/tools/rbook/draft-runtime';
import { replaceUnkept } from '../../src/tools/rbook/draft-runtime-unkept';
import { harnessSessionHash } from '../../src/tools/rbook/harness-session';
import { readTelemetry, targetForStore } from '../../src/tools/rbook/local-telemetry';
import { insertDraft, rawRunner, type DraftRow } from '../../src/tools/rbook/proposals';
import { setExternalSessionOwner } from '../../src/tools/rbook/session-owner';
import { getServerVersion } from '../../src/server-version';
import { seedRbookDb } from '../helpers/seedRbookDb';

const rawSessionId = 'delivery';
const session = harnessSessionHash(rawSessionId);
const answeredChoice = 'Keep the weekly status export in the planning folder.';
let tmp: string;
let dbPath: string;
let projectRoot: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-offer-delivery-'));
  projectRoot = path.join(tmp, 'project');
  dbPath = seedRbookDb(projectRoot);
  env = { ...process.env, RBOOK_CONFIG_DIR: path.join(tmp, 'config') };
});

afterEach(() => {
  jest.restoreAllMocks();
  setExternalSessionOwner(null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

function seedDrafts(count: number, kind?: DraftRow['kind'], firstText?: string): void {
  const db = new Database(dbPath);
  try {
    for (let i = 0; i < count; i++)
      insertDraft(rawRunner(db), {
        text:
          (i === 0 ? firstText : undefined) ??
          `Preserve version 1.2.3 of the item with its exact name ${'😀'.repeat(140)}.`,
        kind: kind ?? (i % 2 ? 'rule' : 'decision'),
        evidence: ['https://example.test/source?q=yes#section'],
        sourceSession: session,
        assistantExcerpt: null,
        outsideContent: 1,
        createdAt: new Date(Date.now() - 2_000).toISOString(),
      });
  } finally {
    db.close();
  }
}

function stampNotes(word: string, now: number): string {
  const runtime = openDraftRuntime(dbPath, env)!;
  try {
    replaceUnkept(runtime, session, [{ text: word, reason: 'busy', detail: '' }], now);
    return runtime.path;
  } finally {
    runtime.close();
  }
}

function prepare(now = Date.now()) {
  return prepareOffer(
    {
      dbPath,
      rawSessionId,
      message: 'continue',
      deadlineAtMs: Date.now() + 20_000,
      env,
      now,
    },
    { projectRoot }
  );
}

async function prompt(failOutput = false, message = 'continue', flags: string[] = []) {
  let output = '';
  const errors: string[] = [];
  const io: CliIo = {
    cwd: projectRoot,
    env,
    startedAtMs: Date.now() + 20_000,
    readStdin: async () =>
      JSON.stringify({ session_id: rawSessionId, cwd: projectRoot, prompt: message }),
    stdout: (s) => {
      if (failOutput) throw new Error('test output unavailable');
      output += s;
    },
    stderr: (s) => errors.push(s),
  };
  await runCli(['hook', 'prompt', ...flags], io);
  return {
    text: output ? String(JSON.parse(output).hookSpecificOutput.additionalContext) : '',
    errors,
  };
}

const lastMeasurement = () =>
  readTelemetry(targetForStore(dbPath)!, env)
    .filter((r) => r.tool === 'hook prompt')
    .pop();

function stamps(): number[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (
      db.prepare('SELECT id FROM proposals WHERE offered_at IS NOT NULL ORDER BY id').all() as {
        id: number;
      }[]
    ).map((row) => row.id);
  } finally {
    db.close();
  }
}

describe('whole entries are accounted for only when the harness receives them', () => {
  it('counts only delivered IDs on genuine overflow, retaining each displayed kind and warning', async () => {
    const total = 42;
    seedDrafts(total);
    const { text } = await prompt();
    expect(text.length).toBeLessThanOrEqual(1_000);
    const ids = [...text.matchAll(/\bP(\d+) \((decision|rule)\)/g)].map((match) =>
      Number(match[1])
    );
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.length).toBeLessThan(total);
    expect(text).toContain(`${total - ids.length} more entries omitted.`);
    expect(stamps()).toEqual(ids);
    expect(lastMeasurement()?.draftsOffered).toBe(ids.length);
    const runtime = openDraftRuntime(dbPath, env, { readonly: true })!;
    try {
      expect(Array.from(offerCounts(runtime, session))).toEqual(ids.map((id) => [id, 1]));
    } finally {
      runtime.close();
    }
    for (const line of text.split('\n').filter((s) => /P\d+ \((decision|rule)\)/.test(s))) {
      expect(line).toMatch(/outside content/i);
      expect(line).toMatch(/evidence|It names/i);
      expect(line).toContain('Unless a recorded decision already answers it,');
    }
    expect(text.match(/drafts settle --draft P<n> --decision N/g)).toHaveLength(1);
  });

  it('leaves recall at least 300 units and delivers its five decisions after the exact offer', async () => {
    seedDrafts(42);
    const db = new Database(dbPath);
    const query = 'explain database resolution decisions';
    try {
      const insert = db.prepare(
        "INSERT INTO strategic_decisions (decision_text,created_at,status) VALUES (?,?,'active')"
      );
      for (let i = 0; i < 5; i++)
        insert.run(
          `Database resolution ${i}. ${'Retain the historical decisions. '.repeat(18)}`,
          new Date().toISOString()
        );
    } finally {
      db.close();
    }
    const expected = prepare().text;
    const { text } = await prompt(false, query);
    expect(text.startsWith(expected + '\n\nRelevant decisions:\n')).toBe(true);
    expect(text.length).toBeLessThanOrEqual(1500);
    expect(text.slice(expected.length + 2).length).toBeGreaterThanOrEqual(300);
    expect(lastMeasurement()?.idsInjected).toEqual(['d:1', 'd:2', 'd:3', 'd:4', 'd:5']);
  });

  it('identifies the declined kinds and their evidence without offering them again', async () => {
    seedDrafts(2);
    const runtime = openDraftRuntime(dbPath, env)!;
    try {
      setShown(runtime, session, [1, 2], Date.now());
    } finally {
      runtime.close();
    }
    const { text } = await prompt(false, 'no thanks');
    expect(text).toContain('declined P1, P2');
    for (const target of ['P1 (decision)', 'P2 (rule)']) {
      const row = text.split('\n').find((line) => line.includes(target));
      expect(row).toMatch(/evidence|It names/i);
      expect(row).toMatch(/outside content/i);
    }
    expect(text).not.toMatch(/fromDraft=|--draft/);
    expect(stamps()).toEqual([]);
    expect(lastMeasurement()?.draftsOffered).toBe(0);
  });

  it('retries the exact notes-only text after a failed stdout, then acknowledges it', async () => {
    stampNotes('first retained line', Date.now());
    const expected = prepare().text;
    expect(expected).toContain('first retained line');
    expect(expected).not.toContain('drafts settle');
    expect((await prompt(true)).errors.join(' ')).toContain('test output unavailable');
    expect((await prompt()).text).toBe(expected);
    expect((await prompt()).text).not.toContain('first retained line');
  });

  it('never reports offers, sets a first-offer time or consumes a reason after failed stdout', async () => {
    seedDrafts(1);
    stampNotes('retained after failed output', Date.now());
    expect((await prompt(true)).errors.join(' ')).toContain('test output unavailable');
    expect(lastMeasurement()?.draftsOffered ?? 0).toBe(0);
    expect(stamps()).toEqual([]);
    const { text } = await prompt();
    expect(text).toContain('retained after failed output');
    expect(lastMeasurement()?.draftsOffered).toBe(1);
    expect(stamps()).toEqual([1]);
    expect((await prompt()).text).not.toContain('retained after failed output');
  });

  it.each([0, 1])('keeps the newer same-millisecond Stop when %i drafts are pending', (count) => {
    seedDrafts(count);
    const now = Date.now();
    stampNotes('first retained line', now);
    const stale = prepare(now);
    expect(stale.text).toContain('first retained line');
    stampNotes('second retained line', now);
    stale.commit();
    const current = prepare(now);
    expect(current.text).toContain('second retained line');
    current.commit();
    expect(prepare(now).text).not.toContain('second retained line');
  });

  it('cannot recreate the notes-only runtime if it is removed after preparing', () => {
    const runtimePath = stampNotes('receipt belongs to the previous file', Date.now());
    const beforeRemoval = prepare();
    fs.unlinkSync(runtimePath);
    beforeRemoval.commit();
    expect(fs.existsSync(runtimePath)).toBe(false);
  });
});

describe('a settle command stays with the decision reminders it applies to', () => {
  const condition = 'Unless a recorded decision already answers it,';
  const template = 'drafts settle --draft P<n> --decision N';

  function atRootLength(length: number): void {
    const project = tmp + path.sep;
    const tail = 'x'.repeat(length - project.length).replace(/(x{179})x(?=x)/g, '$1/');
    projectRoot = project + tail;
    expect(projectRoot).toHaveLength(length);
    dbPath = seedRbookDb(projectRoot);
  }

  function pluginCommand(length: number): string {
    const exec = '/opt/node/bin/node';
    const tail = '/node_modules/@aquex/reasonbook/dist/bin.js';
    const script = '/' + 'x'.repeat(length - exec.length - tail.length - 2) + tail;
    jest.replaceProperty(process, 'argv', [exec, script]);
    return `${exec} ${script}`;
  }

  it.each([1, 2])(
    'keeps teaching with %i decision reminders at the plugin budget',
    async (count) => {
      atRootLength(120);
      const command = pluginCommand(178);
      expect(command).toHaveLength(178);
      seedDrafts(count, 'decision', answeredChoice);
      const db = new Database(dbPath);
      try {
        const now = new Date(Date.now() - 1_000).toISOString();
        db.prepare(
          `INSERT INTO sessions(id,type,title,started_at,owner_key,project_id)
         VALUES('origin','custom','Planning',?,?,'test-project')`
        ).run(new Date(Date.now() - 3_000).toISOString(), `ext:${session}`);
        db.prepare(
          `INSERT INTO strategic_decisions(decision_text,created_at,status,author_session_id,project_id)
         SELECT text,?,'active','origin','test-project' FROM proposals WHERE id=1`
        ).run(now);
      } finally {
        db.close();
      }
      const result = await prompt(false, 'continue', ['--hook-source', 'rbook-plugin']);
      const offer = result.text.split('\n\nRelevant decisions:')[0];
      const rows = offer
        .split('\n')
        .filter((line) => /^Still pending: P\d+ \(decision\)/.test(line));
      expect(offer.length).toBeLessThanOrEqual(1000);
      expect(offer.split(`${command} ${template} --project-root '${projectRoot}'`)).toHaveLength(2);
      expect(offer).toContain('leave the draft pending until it expires');
      expect(rows).toHaveLength(count);
      expect(rows.every((line) => line.includes(condition))).toBe(true);
      for (const line of rows) {
        expect(line).toMatch(
          /drafts list.*ask once.*end with one "Would record: <exact text>" line/i
        );
        expect(line).toContain('Record unbound approvals without fromDraft');
      }
      if (count === 1) expect(rows[0]).toContain('Should I record this decision?');
      else expect(rows.some((line) => !line.includes('Should I record this decision?'))).toBe(true);
    }
  );

  it('fits the later-session warning and question with the longer Codex plugin command', async () => {
    atRootLength(120);
    const command = pluginCommand(195);
    seedDrafts(1, 'decision');
    const runtime = openDraftRuntime(dbPath, env)!;
    try {
      recordSessionStart(runtime, session, Date.now());
    } finally {
      runtime.close();
    }
    const { text } = await prompt(false, 'continue', [
      '--harness',
      'codex',
      '--hook-source',
      'rbook-codex-plugin',
    ]);
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text).toContain(`${command} ${template} --project-root '${projectRoot}'`);
    expect(text).toMatch(
      /From an earlier session, awaiting the operator: P1 \(decision\).*This session read outside content\./
    );
    expect(text).toContain(condition);
    expect(text).toContain('Should I record this decision?');
    expect(text).toMatch(/technical.*Would record: <exact text>/i);
  });

  it('pins the remedy when the hook has no plugin source even through a bare bin shim', async () => {
    seedDrafts(1, 'decision');
    jest.replaceProperty(process, 'argv', ['/opt/node/bin/node', '/install/.bin/reasonbook']);
    const { text } = await prompt();
    expect(text).toContain(
      `npx @aquex/reasonbook@${getServerVersion()} ${template} --project-root '${projectRoot}'`
    );
  });

  it('leaves the condition when the inline root and a compact reminder cannot fit together', async () => {
    atRootLength(430);
    pluginCommand(340);
    seedDrafts(1, 'decision');
    const { text } = await prompt(false, 'continue', ['--hook-source', 'rbook-plugin']);
    expect(text).toContain('Still pending: P1 (decision)');
    expect(text).toContain(condition);
    expect(text).not.toContain(template);
    expect(text.length).toBeLessThanOrEqual(1000);
  });

  it.each(['constraint', 'rule', 'profile'] as const)(
    'does not suggest settlement for %s choices',
    async (kind) => {
      seedDrafts(1, kind);
      const { text } = await prompt();
      expect(text).toContain(`Still pending: P1 (${kind})`);
      expect(text).toContain(condition);
      expect(text).not.toContain(template);
    }
  );

  it('does not suggest settlement when a decision binds to the current answer', async () => {
    seedDrafts(1, 'decision', answeredChoice);
    const runtime = openDraftRuntime(dbPath, env)!;
    try {
      setShown(runtime, session, [1], Date.now());
    } finally {
      runtime.close();
    }
    const { text } = await prompt(false, `I approve this decision: ${answeredChoice}`);
    expect(text).toContain('fromDraft="P1"');
    expect(text).not.toContain(template);
  });

  it('keeps retained notes and a declined row ahead of the settle command', async () => {
    atRootLength(120);
    pluginCommand(178);
    seedDrafts(2, 'decision');
    const now = Date.now();
    const notes = Array.from({ length: 5 }, (_, i) => ({
      text: `Retained notice ${i + 1} ${'n'.repeat(25)}`,
      reason: 'coverage',
      detail: '25%, recorded before the draft',
    }));
    const runtime = openDraftRuntime(dbPath, env)!;
    try {
      setShown(runtime, session, [1], now);
      replaceUnkept(runtime, session, notes, now);
    } finally {
      runtime.close();
    }
    const { text } = await prompt(false, 'no thanks', ['--hook-source', 'rbook-plugin']);
    expect(text).toContain('The operator declined P1');
    expect(text).toContain('Draft P1 (decision):');
    for (const n of [1, 2, 3, 4, 5]) expect(text).toContain(`Retained notice ${n}`);
    expect(text).toMatch(
      /Still pending: P2 \(decision\).*Unless a recorded decision already answers it,/
    );
    expect(text).not.toContain(template);
    expect(stamps()).toEqual([2]);
  });
});
