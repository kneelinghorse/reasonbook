// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Checks the architecture's declared project ID guard and frozen dashboard payload.
// ABOUTME: The RBOOK_PROJECT_ID claim holds only while no runtime path calls validateProjectId.

import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

import { requiresPrivateEvidence } from '../helpers/public-mirror';

const PRIVATE = requiresPrivateEvidence({
  reason: 'architecture.md lives under rbook/docs, which the public mirror does not carry.',
  paths: { architecture: 'rbook/docs/architecture.md' },
});

const SRC = path.resolve(__dirname, '../../src');

function sources(folder: string): string[] {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

PRIVATE.describe("architecture.md's project ID and status contracts", () => {
  it('claims no runtime guard, and the code calls validateProjectId nowhere', () => {
    const doc = fs.readFileSync(PRIVATE.paths.architecture, 'utf8');
    const line = doc.split('\n').findIndex((text) => text.startsWith('RBOOK_PROJECT_ID='));
    const entry = doc
      .split('\n')
      .slice(line, line + 3)
      .join('\n');
    expect(entry).not.toMatch(/must-match guard|fails when the store carries/);
    expect(entry).toMatch(/no\s+#?\s*runtime path calls that method/);

    // The sentence is true only while this holds: a caller would make the setting a guard again.
    const callers = sources(SRC).flatMap((file) =>
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter((text) => /\.validateProjectId\(/.test(text))
        .map((text) => `${path.relative(SRC, file)}: ${text.trim()}`)
    );
    expect(callers).toEqual([]);
  });

  it('names the five frozen rbook_status fields and the warning path for additions', () => {
    const doc = fs.readFileSync(PRIVATE.paths.architecture, 'utf8');
    const section = doc.split(/^### rbook_status$/m)[1]?.split(/^### /m)[0] ?? '';
    const opening = section.trim().split('.')[0];
    // The local-only exact-key assertion in tests/tools/rbook/rbook-status.test.ts pins the wire.
    expect([...opening.matchAll(/`([^`]+)`/g)].map((match) => match[1]).sort()).toEqual([
      'auth_tier',
      'dashboard_url',
      'last_delivery_observed_at',
      'last_sync_at',
      'rbook_address',
    ]);
    expect(section).toMatch(/frozen until its\s+maintainers agree/);
    expect(section).toMatch(/warnings or text instead/);
    expect(section).toContain('decision #1274');
  });
});
