// SPDX-License-Identifier: Apache-2.0
// ABOUTME: CLI feedback and argument refusals must not echo unbounded user input.
// ABOUTME: The JSON and text paths preserve actionable small failures without opening a project store.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../../src/cli';
import { boundErrorValueBytes } from '../../src/tools/rbook/error-bounds';
import { setExternalSessionOwner } from '../../src/tools/rbook/session-owner';
import { seedRbookDb } from '../helpers/seedRbookDb';

const huge = 'x'.repeat(100_000);
async function run(argv: readonly string[], cwd = '/tmp') {
  let stdout = '';
  let stderr = '';
  try {
    const code = await runCli(argv, {
      env: { RBOOK_CONFIG_DIR: process.env.RBOOK_CONFIG_DIR },
      cwd,
      readStdin: async () => '',
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    return { code, stdout, stderr };
  } finally {
    setExternalSessionOwner(null);
  }
}

it.each(['json', 'text'])(
  'feedback %s refuses oversized content without repeating it',
  async (format) => {
    const result = await run(['feedback', '--content', huge, '--format', format]);
    expect(result.code).toBe(1);
    expect(result.stdout.length + result.stderr.length).toBeLessThan(2000);
    if (format === 'json') {
      expect(JSON.parse(result.stdout)).toMatchObject({
        success: false,
        error: { code: 'INVALID_PARAMETER', suggestion: expect.stringContaining('2000') },
      });
    } else {
      expect(result.stderr).toContain('2000');
    }
  }
);

it('unexpected positional arguments preserve the flag remedy without repeating the argument', async () => {
  const result = await run(['init', huge]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('unexpected argument');
  expect(result.stderr).toContain('--');
  expect(result.stdout.length + result.stderr.length).toBeLessThan(2000);
});

it('small feedback validation remains actionable and structurally unchanged', async () => {
  const result = await run(['feedback', '--format', 'json']);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({
    success: false,
    error: {
      code: 'INVALID_PARAMETER',
      message: 'Feedback needs content.',
      suggestion: 'Pass --content <text> describing the friction.',
    },
  });
});

it('charges JSON escapes and keeps supplementary characters whole at a byte boundary', () => {
  const fragment = '"\\😀';
  const value = fragment.repeat(100);
  const suffix = `… [truncated; original JSON length=${JSON.stringify(value).length}]`;
  const expected = `${fragment.repeat(3)}"\\${suffix}`;
  // The next character needs four UTF-8 bytes. A lone UTF-16 half is never a preview boundary.
  const budget = Buffer.byteLength(JSON.stringify(expected)) + 3;
  expect(boundErrorValueBytes(value, budget)).toBe(expected);
  expect(boundErrorValueBytes(fragment, budget)).toBe(fragment);
});

describe('CLI printers bound oversized refusals while keeping their diagnoses', () => {
  let project: string;
  beforeAll(() => {
    project = mkdtempSync(join(tmpdir(), 'rbook-cli-refusals-'));
    seedRbookDb(project);
  });
  afterAll(() => rmSync(project, { recursive: true, force: true }));

  const capture = ['capture', '--session-id', 'bounds-session', '--content', 'A choice'];
  const record = ['decisions', 'record', '--session-id', 'bounds-session', '--content', 'A choice'];
  const missing = `/nonexistent/${huge}`;
  const cases = [
    {
      label: 'capture category validation',
      argv: [...capture, '--format', 'json', '--category', huge],
      jsonCode: 'INVALID_PARAMETER',
    },
    {
      label: 'decision mode validation',
      argv: [...record, '--format', 'json', '--mode', huge],
      jsonCode: 'INVALID_PARAMETER',
    },
    {
      label: 'decision sprint lookup',
      argv: [...record, '--format', 'json', '--sprint', huge],
      jsonCode: 'SPRINT_NOT_FOUND',
      textArgv: [...record, '--sprint', huge],
      message: 'Sprint',
    },
    {
      label: 'init missing project root',
      argv: ['init', '--project-root', missing],
      message: 'Project root does not exist',
    },
    {
      label: 'feedback fix project lookup',
      argv: ['feedback', 'resolve-fixed', '--format', 'json', '--project-root', missing],
      jsonCode: 'RBOOK_NOT_DETECTED',
    },
    {
      label: 'migrate missing database',
      argv: ['migrate', '--project', missing],
      jsonCode: 'MIGRATION_REFUSED',
      message: 'choose the project root with --project',
    },
    {
      label: 'spin-out missing source',
      argv: ['spin-out', '--from', missing, '--to', `${missing}-target`, '--sprint', 's1'],
      jsonCode: 'SPIN_OUT_REFUSED',
      message: 'Never delete a reservation to force recopying.',
    },
    {
      label: 'join unreadable answer',
      argv: ['join', '--apply', missing],
      message: 'Carry the file as written, unchanged.',
    },
    {
      label: 'rename mismatched name and slug',
      argv: ['rename', '--name', huge, '--slug', 'different-slug'],
      jsonCode: 'RENAME_REFUSED',
    },
  ];

  it.each(cases)(
    '$label stays below 2,000 bytes',
    async ({ argv, jsonCode, textArgv, message }) => {
      const result = await run(argv, project);
      const output = result.stdout + result.stderr;
      expect(result.code).toBe(1);
      if (jsonCode)
        expect(JSON.parse(result.stdout)).toMatchObject({
          success: false,
          error: { code: jsonCode },
        });
      if (message) expect(output.includes(message)).toBe(true);
      expect(Buffer.byteLength(output)).toBeLessThan(2000);

      if (textArgv) {
        const text = await run(textArgv, project);
        expect(text.code).toBe(1);
        expect(text.stdout).toContain(message);
        expect(Buffer.byteLength(text.stdout + text.stderr)).toBeLessThan(2000);
      }
    }
  );

  it('keeps a normal rename retry ready to copy', async () => {
    const result = await run(['rename', '--name', 'A Choice', '--slug', 'different-slug'], project);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.suggestion).toContain(
      `reasonbook rename --name "A Choice" --slug "different-slug" --project-root ${JSON.stringify(project)} --apply`
    );
  });

  it('bounds a target path echoed by the filesystem after finding the source store', async () => {
    const result = await run(
      ['spin-out', '--from', project, '--to', join(project, huge), '--sprint', 's1'],
      project
    );
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      success: false,
      error: {
        code: 'SPIN_OUT_REFUSED',
        message: expect.stringContaining('ENAMETOOLONG'),
        suggestion: expect.stringContaining('Never delete a reservation to force recopying.'),
      },
    });
    expect(Buffer.byteLength(result.stdout + result.stderr)).toBeLessThan(2000);
  });

  it('fits multibyte spin-out paths and the whole recovery suggestion in 2,000 bytes', async () => {
    const folder = '界'.repeat(18);
    const source = join(project, folder, folder, folder);
    seedRbookDb(source, { projectId: 'unicode-refusal' });
    const target = join(source, '界'.repeat(10_000));
    const result = await run(
      ['spin-out', '--from', source, '--to', target, '--sprint', 's1'],
      source
    );
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      success: false,
      error: {
        code: 'SPIN_OUT_REFUSED',
        message: expect.stringContaining('ENAMETOOLONG'),
        suggestion: expect.stringContaining(
          'restore a verified backup or resolve the conflict before retrying the exact command. Never delete a reservation to force recopying.'
        ),
      },
    });
    expect(JSON.parse(result.stdout).error.suggestion).toContain(
      `Preserve source ${source} and target `
    );
    expect(Buffer.byteLength(result.stdout + result.stderr)).toBeLessThan(2000);
  });
});
