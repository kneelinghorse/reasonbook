// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Compares the public MCP usage-log field lists with rows written to a scratch log.
// ABOUTME: Covers success, refusal and exception branches through the production serializer.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { seedRbookDb } from '../helpers/seedRbookDb';
import {
  targetForStore,
  telemetryDir,
  unattributedTarget,
} from '../../src/tools/rbook/local-telemetry';
import { withMcpTelemetry } from '../../src/tools/rbook/telemetry-call';

const ROOT = path.resolve(__dirname, '../..');
const PUBLIC_CATEGORY: Readonly<Record<string, string | null>> = {
  ts: 'timestamps',
  session: 'restricted tool/client/session tokens',
  surface: 'restricted tool/client/session tokens',
  client: 'restricted tool/client/session tokens',
  tool: 'restricted tool/client/session tokens',
  action: 'restricted tool/client/session tokens',
  mode: 'restricted tool/client/session tokens',
  ok: 'outcomes',
  refused: 'outcomes',
  lookupMs: 'how long the project lookup took',
  refusedField: 'the published parameter a refusal named',
  idsReturned: 'capped record identifiers',
  idsCited: 'capped record identifiers',
  // The shared row format reserves these hook fields. An MCP row must only write null there.
  failOpen: null,
  ambient: null,
};

function rawRows(folder: string): Record<string, unknown>[] {
  return fs
    .readdirSync(folder)
    .sort()
    .flatMap((file) =>
      fs
        .readFileSync(path.join(folder, file), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    );
}

describe('published MCP usage-log fields', () => {
  let categories: string[];

  beforeAll(async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-mcp-log-docs-'));
    try {
      const projectRoot = path.join(scratch, 'project');
      const dbPath = seedRbookDb(projectRoot);
      const env = { ...process.env, RBOOK_CONFIG_DIR: path.join(scratch, 'config') };
      const observation = {
        name: 'rbook_learnings',
        mode: 'read' as const,
        client: 'fixture/1',
        parameters: ['action', 'learningId', 'projectRoot'],
        env,
      };
      const stored = { ...observation, args: { projectRoot, action: 'show', learningId: 7 } };
      const anonymous = { ...observation, args: { action: 'show', inventedKey: true } };
      await withMcpTelemetry(stored, async () => ({
        structuredContent: { success: true, data: { id: 7 } },
      }));
      await withMcpTelemetry(stored, async () => ({
        isError: true,
        structuredContent: {
          success: false,
          error: { code: 'MISSING_PARAMETER', field: 'learningId' },
        },
      }));
      await withMcpTelemetry(anonymous, async () => ({
        isError: true,
        structuredContent: {
          success: false,
          error: { code: 'INVALID_PARAMETER', field: 'inventedKey' },
        },
      }));
      await withMcpTelemetry(anonymous, async () => ({ isError: true }));
      const protocolError = Object.assign(new Error('fixture protocol failure'), { code: -32602 });
      await expect(
        withMcpTelemetry(anonymous, async () => {
          throw protocolError;
        })
      ).rejects.toBe(protocolError);
      const error = new Error('fixture dispatch failure');
      await expect(
        withMcpTelemetry(anonymous, async () => {
          throw error;
        })
      ).rejects.toBe(error);

      const target = targetForStore(dbPath);
      expect(target).not.toBeNull();
      const storedRows = rawRows(telemetryDir(target!, env));
      const anonymousRows = rawRows(telemetryDir(unattributedTarget(env), env));
      expect(storedRows).toEqual([
        expect.objectContaining({
          ok: true,
          lookupMs: expect.any(Number),
          refusedField: null,
          idsReturned: ['l:7'],
          idsCited: ['l:7'],
        }),
        expect.objectContaining({
          ok: false,
          refused: 'MISSING_PARAMETER',
          refusedField: 'learningId',
        }),
      ]);
      expect(anonymousRows).toEqual([
        expect.objectContaining({
          ok: false,
          refused: 'INVALID_PARAMETER',
          refusedField: 'unknown',
          lookupMs: null,
        }),
        expect.objectContaining({
          ok: false,
          refused: 'TOOL_EXECUTION_ERROR',
          refusedField: 'unspecified',
        }),
        expect.objectContaining({
          ok: false,
          refused: 'PROTOCOL_ERROR',
          refusedField: 'unspecified',
        }),
        expect.objectContaining({
          ok: false,
          refused: 'TOOL_EXECUTION_ERROR',
          refusedField: 'unspecified',
        }),
      ]);

      const observedCategories = new Set<string>();
      for (const row of [...storedRows, ...anonymousRows]) {
        expect(row.surface).toBe('mcp');
        for (const [key, value] of Object.entries(row)) {
          expect(Object.keys(PUBLIC_CATEGORY)).toContain(key);
          const category = PUBLIC_CATEGORY[key];
          if (category === null) expect(value).toBeNull();
          else observedCategories.add(category);
        }
      }
      categories = [...observedCategories].sort();
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.each(['docs/privacy.md', 'docs/trust.md', 'plugins/reasonbook-chat/README.md'])(
    'discloses all MCP categories in %s',
    (file) => {
      const document = fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\s+/g, ' ');
      const list = document.match(
        /MCP usage log (?:contains|stores) (.+?), (?:never|without) argument/
      );
      expect(list?.[1].split(/, | and /).sort()).toEqual(categories);
    }
  );
});
