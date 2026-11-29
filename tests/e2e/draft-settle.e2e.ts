// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Executes settlement commands printed by the packed MCP server and prompt hook.
// ABOUTME: An older CLI on PATH and an empty offline npm cache force the intended installed command.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import Database from 'better-sqlite3';
import { harnessSessionHash } from '../../src/tools/rbook/harness-session';
import { seedRbookDb } from '../helpers/seedRbookDb';
import { installPackedArtifact } from './packed-artifact';
import { connectStdioServer, type ToolResult } from './stdio-harness';

const REPO_ROOT = path.resolve(__dirname, '../..');
const SESSION = 'settle-e2e';
const PROJECT_ID = 'settle-e2e-project';
const CHOICE = 'Keep the weekly status report in the planning folder.';
const DECISION_ID = 7;
const ROOT_PLACEHOLDER = `"<the root on this answer's Project: line>"`;
const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

/** Seed an unapproved proposal and a same-chat, recorded choice the private proof rule accepts. */
function seedAnswer(project: string): string {
  const dbPath = seedRbookDb(project, { projectId: PROJECT_ID });
  const db = new Database(dbPath);
  try {
    const now = Date.now();
    const created = new Date(now - 2000).toISOString();
    const sessionHash = harnessSessionHash(SESSION);
    db.prepare(
      'INSERT INTO proposals (text, kind, source_session, created_at) VALUES (?, ?, ?, ?)'
    ).run(CHOICE, 'decision', sessionHash, created);
    db.prepare(
      'INSERT INTO sessions (id, type, title, started_at, project_id, owner_key) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(SESSION, 'custom', 'Settlement E2E', created, PROJECT_ID, `ext:${sessionHash}`);
    db.prepare(
      'INSERT INTO strategic_decisions (id, decision_text, created_at, project_id, author_session_id) VALUES (?, ?, ?, ?, ?)'
    ).run(DECISION_ID, CHOICE, new Date(now - 1000).toISOString(), PROJECT_ID, SESSION);
    return dbPath;
  } finally {
    db.close();
  }
}

describe('printed settlement commands from the packed install', () => {
  let artifact: ReturnType<typeof installPackedArtifact>;
  let pinnedCli: string;
  let pluginBin: string;
  let stubDir: string;

  beforeAll(() => {
    artifact = installPackedArtifact(REPO_ROOT, mkTmp);
    const packageRoot = path.dirname(path.dirname(artifact.serverPath));
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
    pinnedCli = `npx ${pkg.name}@${pkg.version}`;
    pluginBin = path.join(packageRoot, 'dist', 'bin.js');
    stubDir = mkTmp('rbook-settle-old-cli-');
    fs.writeFileSync(
      path.join(stubDir, 'reasonbook'),
      '#!/bin/sh\necho "Old CLI: unknown command" >&2\nexit 97\n',
      { mode: 0o755 }
    );
  }, 240_000);

  afterAll(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    { source: 'MCP refusal', rootLength: 120, codex: false },
    { source: 'MCP refusal', rootLength: 145, codex: false },
    { source: 'MCP refusal', rootLength: 120, codex: true },
    { source: 'MCP refusal', rootLength: 145, codex: true },
    { source: 'plain hook', rootLength: 120, codex: false },
    { source: 'plugin hook', rootLength: 120, codex: false },
  ])(
    'executes the $source remedy at a $rootLength-character root (Codex metadata $codex)',
    async ({ source, rootLength, codex }) => {
      const scratch = mkTmp('rbook-settle-e2e-');
      const project = path.join(
        scratch,
        `project's folder`.padEnd(rootLength - scratch.length - 1, 'x')
      );
      expect(project).toHaveLength(rootLength);
      const dbPath = seedAnswer(project);
      const env: Record<string, string> = {
        ...(process.env as Record<string, string>),
        HOME: scratch,
        RBOOK_CONFIG_DIR: path.join(scratch, 'config'),
        RBOOK_AMBIENT: 'on',
        RBOOK_CHECKPOINT_SYNC: 'off',
        RBOOK_SHARED_SYNC: 'off',
        CLAUDE_PID: String(process.pid),
        PATH: `${stubDir}${path.delimiter}${process.env.PATH}`,
        npm_config_offline: 'true',
        npm_config_cache: path.join(scratch, 'empty-npm-cache'),
        npm_config_update_notifier: 'false',
      };
      delete env.CLAUDE_CODE_SESSION_ID;
      delete env.CLAUDE_PROJECT_DIR;
      delete env.RBOOK_AGENT_ROLE;
      const run = (command: string, args: string[], input?: string) =>
        spawnSync(command, args, {
          cwd: artifact.hostDir,
          env,
          encoding: 'utf8',
          input,
          timeout: 15_000,
        });
      // A bare command would find the older CLI in this exact environment.
      expect(run('/bin/sh', ['-c', 'reasonbook --version'])).toMatchObject({ status: 97 });

      // The prompt opens the actual draft runtime without giving the proposal an approval window.
      const plugin = source === 'plugin hook';
      const prompt = run(
        plugin ? process.execPath : artifact.binPath,
        plugin
          ? [pluginBin, 'hook', 'prompt', '--hook-source', 'rbook-plugin']
          : ['hook', 'prompt'],
        JSON.stringify({ session_id: SESSION, cwd: project, prompt: 'Continue with the work.' })
      );
      expect(prompt).toMatchObject({ status: 0 });
      const offer = JSON.parse(prompt.stdout).hookSpecificOutput.additionalContext as string;
      expect(offer.match(/P\d+ \(decision\)/g)).toEqual(['P1 (decision)']);

      let text = offer;
      let printedRoot: string | undefined;
      if (source === 'MCP refusal') {
        const server = await connectStdioServer({
          serverPath: artifact.serverPath,
          cwd: artifact.hostDir,
          env,
        });
        try {
          const refusal = (await server.client.callTool({
            name: 'rbook_decisions',
            arguments: { action: 'record', fromDraft: 'P1', projectRoot: project },
            ...(codex
              ? {
                  _meta: {
                    'x-codex-turn-metadata': {},
                    sessionId: SESSION,
                    'codex/sandbox-state-meta': { sandboxCwd: pathToFileURL(project).href },
                  },
                }
              : {}),
          })) as ToolResult;
          expect(refusal).toMatchObject({
            isError: true,
            structuredContent: {
              error: {
                code: 'APPROVAL_REQUIRED',
                message: expect.any(String),
                suggestion: expect.any(String),
              },
            },
          });
          const { message, suggestion } = refusal.structuredContent!.error!;
          for (const field of [message, suggestion]) {
            expect(field).not.toContain('[truncated');
            expect(JSON.stringify(field).length).toBeLessThanOrEqual(512);
          }
          expect(suggestion!.includes('Keep one Codex conversation running.')).toBe(codex);
          text = suggestion!;
          printedRoot = server.textOf(refusal).match(/^Project: (.+)/)?.[1];
        } finally {
          await server.close();
        }
      }

      // Execute the printed shell words, changing only the documented operand placeholders.
      const remedy = text.match(/`([^`\n]+ drafts settle --draft [^`\n]+)`/)?.[1];
      if (!remedy) throw new Error(`No runnable settlement command in ${text}`);
      expect(
        remedy.startsWith(
          `${plugin ? `${process.execPath} ${pluginBin}` : pinnedCli} drafts settle `
        )
      ).toBe(true);
      expect(remedy).toContain(`--draft ${source === 'MCP refusal' ? 'P1' : 'P<n>'} --decision N`);
      let command = remedy
        .replace('--draft P<n>', '--draft P1')
        .replace('--decision N', `--decision ${DECISION_ID}`);
      if (rootLength > 120) {
        expect(command).toContain(ROOT_PLACEHOLDER);
        expect(printedRoot).toBe(project);
        command = command.replace(ROOT_PLACEHOLDER, `'${printedRoot!.replace(/'/g, "'\\''")}'`);
      }
      const settled = run('/bin/sh', ['-c', command]);
      expect(settled).toMatchObject({
        status: 0,
        stdout: `Settled P1 by d:${DECISION_ID}.\n`,
        stderr: '',
      });

      const db = new Database(dbPath, { readonly: true });
      try {
        expect(db.prepare('SELECT outcome, approval_mode, record_id FROM proposals').all()).toEqual(
          [{ outcome: 'answered', approval_mode: 'settled', record_id: `d:${DECISION_ID}` }]
        );
      } finally {
        db.close();
      }
    },
    60_000
  );
});
