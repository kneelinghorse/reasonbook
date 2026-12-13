// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Inspect or preview one explicit project's whole-record Dashboard upload setting.
// ABOUTME: Only an explicit apply changes the marker, under a guard that survives SQLite replacement.

import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { directoryEditionError, isDirectoryEdition } from '../edition';
import { settingIsOff } from '../intelligence/legacy-compat';
import { RbookDetector } from '../intelligence/rbook-detector';
import {
  assertUploadIdentity,
  readUploadMarker,
  readUploadSetting,
  readUploadSource,
  UPLOAD_GUARD,
  UPLOAD_MARKER,
  UPLOAD_OFF_BYTES,
  type UploadSource,
} from '../tools/rbook/dashboard-upload-policy';
import { isReadOnlyAgentSession } from '../tools/rbook/read-only-agent-guard';
import { oneLine, type CliIo } from './core';

type Mode = 'off' | 'inherit';

interface Request {
  readonly root: string;
  readonly mode?: Mode;
  readonly apply: boolean;
}

const USAGE =
  'Use reasonbook config dashboard-upload [off|inherit] --project-root <folder> [--apply]. Omit --apply to preview.';

const RECOVERY =
  'Have the owner stop all uploaders and setters, then inspect the database folder, permissions, dashboard-uploads.lock and dashboard-uploads.off offline. Preserve unexpected files. Remove only a verified abandoned empty guard after confirming the intended protection. Recheck the setting before restarting.';

function parseRequest(argv: readonly string[], io: CliIo): Request {
  let folder: string | undefined;
  let apply = false;
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--project-root' || arg.startsWith('--project-root=')) {
      if (folder !== undefined) throw new Error('Supply --project-root only once.');
      folder = arg === '--project-root' ? argv[++i] : arg.slice('--project-root='.length);
      if (!folder?.trim() || folder.startsWith('-'))
        throw new Error('--project-root needs a folder.');
      if (folder.split(/[/\\]/).includes('..'))
        throw new Error('Choose the project folder directly, without a parent (..) segment.');
    } else if (arg === '--apply' && !apply) apply = true;
    else if (arg.startsWith('-')) throw new Error('Unknown, repeated or valued switch.');
    else words.push(arg);
  }
  if (!folder) throw new Error('An explicit project folder is required.');
  const [action, mode] = words;
  if (
    action !== 'dashboard-upload' ||
    words.length > 2 ||
    (mode !== undefined && mode !== 'off' && mode !== 'inherit') ||
    (apply && !mode)
  )
    throw new Error('Choose off or inherit once, or omit both the mode and --apply to inspect.');
  if (apply && isReadOnlyAgentSession(io.env))
    throw new Error('A read-only session cannot apply this change.');
  return { root: path.resolve(io.cwd, folder), mode, apply };
}

/** Match the core tables accepted by restore. An arbitrary SQLite file with metadata is not enough. */
function projectId(source: UploadSource): string {
  assertUploadIdentity(source);
  const db = new Database(source.dbPath, { fileMustExist: true, readonly: true, timeout: 250 });
  try {
    db.pragma('trusted_schema = OFF');
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('missions','sessions','contexts','metadata')"
      )
      .all();
    if (tables.length !== 4) throw new Error('Expected an existing Reasonbook project database.');
    const ids = db
      .prepare("SELECT value FROM metadata WHERE key='project_id' LIMIT 2")
      .pluck()
      .all();
    if (ids.length !== 1 || typeof ids[0] !== 'string' || !ids[0].trim())
      throw new Error('Expected one nonblank stored project ID (metadata.project_id).');
    return ids[0];
  } finally {
    db.close();
  }
}

function verifyProject(source: UploadSource, id: string): void {
  if (projectId(source) !== id) throw new Error('The stored project ID changed.');
  assertUploadIdentity(source);
}

async function detectProject(source: UploadSource): Promise<void> {
  const detected = await RbookDetector.getInstance().detect(source.projectRoot, {
    forceRefresh: true,
  });
  if (!detected.databasePath) throw new Error('Select an existing Reasonbook project folder.');
  assertUploadIdentity(source, detected.databasePath);
}

function sameEntry(now: fs.BigIntStats, expected: fs.BigIntStats): boolean {
  return (
    now.dev === expected.dev && now.ino === expected.ino && now.birthtimeNs === expected.birthtimeNs
  );
}

function checkDirectory(file: string, expected: fs.BigIntStats): void {
  const now = fs.lstatSync(file, { bigint: true });
  if (!now.isDirectory() || !sameEntry(now, expected))
    throw new Error(`The directory at ${file} changed.`);
}

/** Do not hold a SQLite lock. A restore can replace that inode without moving this guard. */
async function applyMode(source: UploadSource, id: string, mode: Mode): Promise<Mode> {
  const folder = path.dirname(source.dbPath);
  const guard = path.join(folder, UPLOAD_GUARD);
  const marker = path.join(folder, UPLOAD_MARKER);
  let before: Mode;
  const parent = fs.openSync(
    folder,
    fs.constants.O_DIRECTORY | fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
  );
  try {
    // Take this timestamp after the read-only identity open can create SQLite WAL sidecars.
    // Even an unchanged off acquires and releases the guard, changing directory ctime.
    const directory = fs.fstatSync(parent, { bigint: true });
    fs.fsyncSync(parent); // Preflight directory sync support before creating anything.
    assertUploadIdentity(source);
    checkDirectory(folder, directory);
    if (fs.fstatSync(parent, { bigint: true }).ctimeNs !== directory.ctimeNs)
      throw new Error('The database folder changed during preflight. Check the setting again.');
    fs.mkdirSync(guard, 0o700);
    const owned = fs.lstatSync(guard, { bigint: true });
    const checkOwner = () => {
      checkDirectory(folder, directory);
      checkDirectory(guard, owned);
    };
    let interrupted = false;
    try {
      fs.fsyncSync(parent);
      // Serialize before either the first await or the first marker observation. A stale
      // inherit must not consume an off that another setter just confirmed or created.
      await detectProject(source);
      verifyProject(source, id);
      before = readUploadMarker(marker) ? 'off' : 'inherit';
      assertUploadIdentity(source);
      checkOwner();
      if (mode !== before) {
        if (mode === 'off') {
          const fd = fs.openSync(marker, 'wx', 0o600);
          interrupted = true;
          try {
            fs.writeFileSync(fd, UPLOAD_OFF_BYTES);
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        } else {
          fs.unlinkSync(marker);
          interrupted = true;
        }
        fs.fsyncSync(parent);
      }
      if (Boolean(readUploadMarker(marker)) !== (mode === 'off'))
        throw new Error('The saved upload setting failed verification.');
      verifyProject(source, id);
      interrupted = false;
    } finally {
      // An interrupted edit may already have removed the marker. Leave the guard in place
      // until the owner can inspect it. Never clean up another writer's guard or any contents.
      if (!interrupted) {
        checkOwner();
        fs.rmdirSync(guard);
        fs.fsyncSync(parent);
      }
    }
  } finally {
    fs.closeSync(parent);
  }
  verifyProject(source, id);
  if (Boolean(readUploadSetting(source.projectRoot, source).marker) !== (mode === 'off'))
    throw new Error('The upload setting changed at completion.');
  return before;
}

function report(request: Request, before: Mode, io: CliIo): string {
  const { mode, apply } = request;
  const saved = mode && apply ? mode : before;
  const checkpoint = settingIsOff('RBOOK_CHECKPOINT_SYNC', io.env) ? 'off' : 'permitted';
  const lines = [
    `Saved setting: ${saved}`,
    `This CLI's checkpoint switch (RBOOK_CHECKPOINT_SYNC) is ${checkpoint}. A running server's environment may differ.`,
  ];
  if (mode)
    lines.push(
      !apply
        ? `Preview only. Requested ${mode}. Use --apply only for the owner's chosen setting.`
        : mode === before
          ? `Unchanged. Already ${mode}.`
          : `Applied ${mode}.`
    );
  return [
    ...lines,
    'This command sends no request. Off blocks new whole-record Dashboard registration and uploads from this folder. Requests already admitted may start or finish after off.',
    'Inherit does not guarantee delivery. Even old queued work can send the entire record, including work done while off. Agents must never restore inherit without the owner’s explicit choice.',
    'Messages, shares and other transfers have separate controls. Hosted history remains. Update and restart older servers before relying on off.',
    'The local dashboard-uploads.off file may appear in Git. Losing it removes protection. Check copies and new folders before opening them with uploads enabled.',
  ].join('\n');
}

export async function runDashboardUpload(argv: readonly string[], io: CliIo): Promise<number> {
  if (isDirectoryEdition(io.env)) {
    io.stderr(directoryEditionError().suggestion!);
    return 1;
  }
  let request: Request;
  try {
    request = parseRequest(argv, io);
  } catch (error) {
    io.stderr(`${oneLine((error as Error).message)} ${USAGE}`);
    return 1;
  }
  let target = '';
  let applying = false;
  try {
    const source = readUploadSource(request.root);
    if (!request.apply) await detectProject(source);
    const id = projectId(source);
    const root = path.resolve(path.dirname(source.dbPath), '..', '..');
    target = `Project ${JSON.stringify(root)} (ID ${JSON.stringify(id)})`;
    let before: Mode;
    if (request.apply && request.mode) {
      applying = true;
      before = await applyMode(source, id, request.mode);
    } else before = readUploadSetting(source.projectRoot, source).marker ? 'off' : 'inherit';
    io.stdout(`${target}\n${report(request, before, io)}\n`);
    return 0;
  } catch (error) {
    const state = applying
      ? 'The effect of this change is uncertain.'
      : 'Cannot verify the upload setting.';
    const { code, message } = error as NodeJS.ErrnoException;
    const detail = code && !message.includes(code) ? `${message} (${code})` : message;
    io.stderr(`${oneLine(target || request.root)}. ${state} ${oneLine(detail)} ${RECOVERY}`);
    return 1;
  }
}
