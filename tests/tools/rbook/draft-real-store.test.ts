// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Proves which Claude and Codex replies survive registered recording on a copy of the live store.
// ABOUTME: Private evidence is declared explicitly; all hook, runtime and record writes stay in a temporary project.

import { afterEach, expect, it, jest } from '@jest/globals';
import type { CallToolResult, Server } from '@modelcontextprotocol/server';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';

import { runCli } from '../../../src/cli';
import { buildMissionProtocolContext, registerToolHandlers } from '../../../src/index';
import { ProjectGraphRegistry } from '../../../src/intelligence/project-graph-registry';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import { setExternalSessionOwner } from '../../../src/tools/rbook/session-owner';
import { requiresPrivateEvidence } from '../../helpers/public-mirror';
import { reidentifyRbookTestStore } from '../../helpers/seedRbookDb';

const PRIVATE = requiresPrivateEvidence({
  reason:
    'The proposal positive-fire test needs a temporary SQLite backup of the live project store.',
  paths: { liveDb: 'rbook/db/rbook.sqlite' },
});

PRIVATE.describe('draft approval on a copy of the live store', () => {
  let tmp: string | undefined;
  const savedConfig = process.env.RBOOK_CONFIG_DIR;
  const savedSession = process.env.CLAUDE_CODE_SESSION_ID;
  const savedRoot = process.env.RBOOK_PROJECT_ROOT;

  afterEach(() => {
    jest.restoreAllMocks();
    setExternalSessionOwner(null);
    if (savedConfig === undefined) delete process.env.RBOOK_CONFIG_DIR;
    else process.env.RBOOK_CONFIG_DIR = savedConfig;
    if (savedSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
    else process.env.CLAUDE_CODE_SESSION_ID = savedSession;
    if (savedRoot === undefined) delete process.env.RBOOK_PROJECT_ROOT;
    else process.env.RBOOK_PROJECT_ROOT = savedRoot;
    ProjectGraphRegistry.resetInstance();
    RbookDetector.resetInstance();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function openCopy(harness: 'claude' | 'codex') {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-draft-live-copy-'));
    const projectRoot = path.join(tmp, 'project');
    const dbPath = path.join(projectRoot, 'rbook/db/rbook.sqlite');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const live = new Database(PRIVATE.paths.liveDb, { readonly: true });
    try {
      await live.backup(dbPath);
    } finally {
      live.close();
    }
    process.env.RBOOK_CONFIG_DIR = path.join(tmp, 'config');
    // If request routing regresses, a process-folder fallback must never reach the live store.
    jest.spyOn(process, 'cwd').mockReturnValue(tmp);
    delete process.env.CLAUDE_CODE_SESSION_ID;
    // MCP ignores the legacy root variable. Only Codex supplies a client folder here.
    if (harness === 'codex') process.env.RBOOK_PROJECT_ROOT = projectRoot;
    else delete process.env.RBOOK_PROJECT_ROOT;
    reidentifyRbookTestStore(projectRoot);
    RbookDetector.resetInstance();
    ProjectGraphRegistry.resetInstance();
    const session = 'draft-real-store-positive-fire';
    const hook = async (event: string, fields: Record<string, unknown>): Promise<string> => {
      let stdout = '';
      let stderr = '';
      const code = await runCli(['hook', event, '--harness', harness], {
        env: { ...process.env, CLAUDE_PID: String(process.ppid) },
        cwd: projectRoot,
        // s98-m08: room load cannot spend (#1558); this test checks what the hook does, not its deadline.
        startedAtMs: Date.now() + 20_000,
        readStdin: async () => JSON.stringify({ session_id: session, cwd: projectRoot, ...fields }),
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      });
      setExternalSessionOwner(null);
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
      return stdout;
    };
    await hook('session-start', { source: 'startup' });
    let call!: (request: unknown) => Promise<CallToolResult>;
    registerToolHandlers(await buildMissionProtocolContext(), {
      setRequestHandler(method: string, handler: typeof call) {
        if (method === 'tools/call') call = handler;
      },
      setNotificationHandler: () => {},
      getClientCapabilities: () => ({}),
    } as unknown as Server);
    const record = async (fields: Record<string, unknown>) => {
      const answer = await call({
        params: {
          name: 'rbook_decisions',
          arguments: {
            action: 'record',
            ...(harness === 'claude' ? { projectRoot } : {}),
            ...fields,
          },
          ...(harness === 'codex'
            ? {
                _meta: {
                  'x-codex-turn-metadata': {},
                  sessionId: session,
                  'codex/sandbox-state-meta': { sandboxCwd: pathToFileURL(projectRoot).href },
                },
              }
            : {}),
        },
      });
      return answer.structuredContent as { success: boolean; data?: { decisionId: number } };
    };
    return { dbPath, hook, record, marker: path.basename(tmp) };
  }

  it('Stop creates a pending draft; the operator approves it; the dispatched record carries those words', async () => {
    const { dbPath, hook, record, marker } = await openCopy('claude');
    const content = `Keep the proposal approval probe in its temporary project ${marker} because the live store must stay unchanged.`;
    expect(await hook('stop', { last_assistant_message: `Would record: ${content}` })).toBe('');
    const read = new Database(dbPath, { readonly: true });
    try {
      const draft = read
        .prepare('SELECT id, outcome FROM proposals WHERE text = ?')
        .get(content) as { id: number; outcome: string };
      expect(draft.outcome).toBe('pending');
      const fromDraft = `P${draft.id}`;
      expect(
        await hook('prompt', {
          prompt: `I approve this decision: ${content}`,
          prompt_id: 'approval-turn',
        })
      ).toContain(fromDraft);
      const result = await record({ content, fromDraft });
      expect(result.success).toBe(true);
      expect(
        read
          .prepare(
            'SELECT decision_text, approval_mode, approval_draft, approval_words FROM strategic_decisions WHERE id = ?'
          )
          .get(result.data!.decisionId)
      ).toEqual({
        decision_text: content,
        approval_mode: 'approved',
        approval_draft: fromDraft,
        approval_words: `I approve this decision: ${content}`,
      });
      expect(
        read
          .prepare('SELECT outcome, record_id, approval_mode FROM proposals WHERE id = ?')
          .get(draft.id)
      ).toEqual({
        outcome: 'approved',
        record_id: `d:${result.data!.decisionId}`,
        approval_mode: 'approved',
      });
    } finally {
      read.close();
    }
  });

  const routes = [
    ['claude', false],
    ['claude', true],
    ['codex', false],
    ['codex', true],
  ] as const;

  it.each(routes)(
    '%s links a new yes to the exact technical choice shown again (explicit content=%s)',
    async (harness, explicit) => {
      const { dbPath, hook, record } = await openCopy(harness);
      const read = new Database(dbPath, { readonly: true });
      try {
        const proposals = read.prepare(
          'SELECT id, text, outcome, record_id FROM proposals WHERE id >= ? ORDER BY id'
        );
        const choices = [
          'Save the export to `weekly  report.csv`',
          'Fetch reports from https://reports.example.test/export?format=weekly',
        ];
        for (const [index, content] of choices.entries()) {
          const prompt = (words: string, step: string) => {
            const turn = `technical-${index}-${step}`;
            return hook('prompt', { prompt: words, prompt_id: turn, turn_id: turn });
          };
          const line = `Would record: ${content}`;
          await hook('stop', { last_assistant_message: line });
          const rows = read
            .prepare("SELECT id FROM proposals WHERE text = ? AND outcome = 'pending'")
            .all(content) as { id: number }[];
          expect(rows).toHaveLength(1);
          const { id } = rows[0];
          const fromDraft = `P${id}`;
          await prompt('Leave that open for now.', 'first');
          await hook('stop', { last_assistant_message: 'We can revisit it later.' });
          const reminder = await prompt('Show the open choice.', 'reminder');
          expect(reminder).toContain(`Still pending: ${fromDraft} (decision)`);
          expect(reminder).toContain('Would record:');

          await hook('stop', { last_assistant_message: line });
          const question = await prompt('Why this choice?', 'question');
          expect(question).toContain('Answer the question.');
          expect(question).toContain('drafts list');
          expect(question).toMatch(/exact text/i);
          expect(question).not.toContain('fromDraft');

          // The reminder preview folds the spaces in the filename. Re-show the full line.
          await hook('stop', { last_assistant_message: `Should I keep this choice?\n${line}` });
          expect(proposals.all(id)).toEqual([
            { id, text: content, outcome: 'pending', record_id: null },
          ]);
          expect(await prompt('yes', 'answer')).toContain(fromDraft);
          const result = await record({ fromDraft, ...(explicit ? { content } : {}) });
          expect(result.success).toBe(true);
          const decisionId = result.data!.decisionId;
          expect(proposals.all(id)).toEqual([
            { id, text: content, outcome: 'approved', record_id: `d:${decisionId}` },
          ]);
          expect(
            read
              .prepare(
                'SELECT decision_text, approval_draft, approval_mode, approval_words FROM strategic_decisions WHERE id = ?'
              )
              .get(decisionId)
          ).toEqual({
            decision_text: content,
            approval_draft: fromDraft,
            approval_mode: 'approved',
            approval_words: 'yes',
          });
        }
      } finally {
        read.close();
      }
    }
  );

  it.each(routes)(
    '%s keeps a partial answer with its own turn (explicit content=%s)',
    async (harness, explicit) => {
      const { dbPath, hook, record, marker } = await openCopy(harness);
      const layout = `Use the first layout for the dashboard widgets in ${marker}.`;
      const report = `Retain the monthly report for comparison in ${marker}.`;
      const rule = `Send all export requests to the archive team for ${marker}.`;
      const first = 'Use the first layout, leave the others open.';
      await hook('stop', {
        last_assistant_message: `Would record: ${layout}\nWould record: ${report}\nWould record (rule): ${rule}`,
      });
      await hook('prompt', { prompt: first, prompt_id: 'partial', turn_id: 'partial' });
      const read = new Database(dbPath, { readonly: true });
      try {
        const proposal = read.prepare(
          'SELECT id, outcome, record_id, approval_mode FROM proposals WHERE text = ?'
        );
        const decision = read.prepare(
          'SELECT approval_mode, approval_draft, approval_words FROM strategic_decisions WHERE decision_text = ?'
        );
        const label = (text: string) => 'P' + (proposal.get(text) as { id: number }).id;
        const from = (text: string) =>
          record({ fromDraft: label(text), ...(explicit ? { content: text } : {}) });
        const pending = { outcome: 'pending', record_id: null, approval_mode: null };
        const refused = { success: false, error: { code: 'APPROVAL_REQUIRED' } };
        expect(await from(rule)).toMatchObject(refused);
        expect(proposal.get(rule)).toMatchObject(pending);
        expect(await from(layout)).toMatchObject({ success: true });
        expect(decision.get(layout)).toEqual({
          approval_mode: 'agent-judged',
          approval_draft: label(layout),
          approval_words: first,
        });

        // An informal follow-up has no draft binding. Even a new yes cannot turn
        // “leave the others open” into approval of the report.
        await hook('stop', { last_assistant_message: 'Should we keep that report?' });
        await hook('prompt', { prompt: 'yes', prompt_id: 'later', turn_id: 'later' });
        expect(await from(report)).toMatchObject(refused);
        expect(decision.get(report)).toBeUndefined();
        expect(proposal.get(report)).toMatchObject(pending);
        expect(await record({ content: report })).toMatchObject({ success: true });
        expect(decision.get(report)).toEqual({
          approval_mode: null,
          approval_draft: null,
          approval_words: null,
        });
        expect(proposal.get(report)).toMatchObject(pending);
      } finally {
        read.close();
      }
    }
  );
});
