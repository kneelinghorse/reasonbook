// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Remembers the private runtime key established by a verified writable project open.
// ABOUTME: A blocked project can reuse that key while its physical file still matches.
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { draftRuntimeDir } from './draft-runtime';
import { safeDestination } from './local-telemetry';
import { draftStoreKey, plainSqliteFile } from './store-key';

export function draftProjectIdentity(dbPath: string): string | undefined {
  try {
    const stat = fs.statSync(dbPath, { bigint: true });
    return stat.isFile() ? `${stat.dev}:${stat.ino}` : undefined;
  } catch {
    return undefined;
  }
}

function authorityFile(dbPath: string, env: NodeJS.ProcessEnv): string {
  const key = draftStoreKey({ dbPath, projectId: 'draft-runtime-authority' });
  return path.join(draftRuntimeDir(env), 'owners', key);
}

/** A remembered key can only open an already existing runtime for this same project file. */
export function knownDraftAuthority(dbPath: string, env: NodeJS.ProcessEnv): string | undefined {
  const identity = draftProjectIdentity(dbPath);
  if (!identity) return;
  const file = authorityFile(dbPath, env);
  if (!safeDestination(file, { dbPath, projectId: '' }) || !plainSqliteFile(file)) return;
  try {
    const [remembered, key] = fs.readFileSync(file, 'utf8').trimEnd().split(' ');
    if (remembered === identity && /^[a-f0-9]{32}$/.test(key)) return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function rememberDraftAuthority(
  dbPath: string,
  env: NodeJS.ProcessEnv,
  verifiedIdentity: string | undefined,
  storeKey: string
): void {
  if (!verifiedIdentity || draftProjectIdentity(dbPath) !== verifiedIdentity) return;
  try {
    if (knownDraftAuthority(dbPath, env) === storeKey) return;
    const file = authorityFile(dbPath, env);
    const target = { dbPath, projectId: '' };
    if (!safeDestination(file, target) || !plainSqliteFile(file)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (!safeDestination(file, target) || !plainSqliteFile(file)) return;
    const temporary = file + '.' + randomUUID();
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(fd, `${verifiedIdentity} ${storeKey}\n`);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  } catch (error) {
    process.stderr.write(`draft runtime identity could not be remembered: ${String(error)}\n`);
  }
}
