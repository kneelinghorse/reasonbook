// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Serializes migration and recovery across processes without a stale-lock ownership race.
// ABOUTME: SQLite releases this runtime-only lock on process death; its file is never unlinked.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import Database from 'better-sqlite3';

/** One directory by its exact filesystem identity, irrespective of the spelling used to reach it. */
export function migrationRootIdentity(root: string): string {
  const folder = fs.statSync(root, { bigint: true });
  if (!folder.isDirectory()) throw new Error(`Migration root is not a directory: ${root}`);
  return `${folder.dev}:${folder.ino}`;
}

const fileName = (identity: string) =>
  `${createHash('sha256').update(identity).digest('hex')}.sqlite`;

/** Retain the pre-existing behavior on hosts without Unix UID and mode checks. */
function legacyCoordinator(root: string): string {
  const folder = fs.statSync(root);
  const owner = os.userInfo().username;
  const directory = path.join(os.tmpdir(), `reasonbook-migration-locks-${owner}`);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0)
    throw new Error(`Unsafe migration coordination directory: ${directory}`);
  const file = path.join(directory, fileName(`${folder.dev}:${folder.ino}`));
  if (fs.existsSync(file)) {
    const state = fs.lstatSync(file);
    if (!state.isFile() || state.nlink !== 1)
      throw new Error(`Unsafe migration coordinator: ${file}`);
  }
  return file;
}

function createOnce(create: () => void): void {
  try {
    create();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

function checkPrivateFile(file: string, state: fs.Stats, uid: number): void {
  if (!state.isFile() || state.nlink !== 1 || state.uid !== uid || (state.mode & 0o7777) !== 0o600)
    throw new Error(`Unsafe migration coordinator file: ${file}`);
}

export function migrationCoordinatorPath(root: string): string {
  const uid = process.getuid?.();
  if (uid === undefined) return legacyCoordinator(root);
  const identity = migrationRootIdentity(root);
  // userInfo reads the account database. homedir and tmpdir are both driven by shell variables.
  const account = os.userInfo();
  if (!path.isAbsolute(account.homedir) || account.uid !== uid)
    throw new Error(`Cannot verify the operating-system account home: ${account.homedir}`);
  const home = fs.realpathSync(account.homedir);
  const accountHome = fs.lstatSync(home);
  if (!accountHome.isDirectory() || accountHome.uid !== uid || (accountHome.mode & 0o022) !== 0)
    throw new Error(`Unsafe operating-system account home for migration: ${home}`);
  const directory = path.join(home, '.reasonbook-migration-locks');
  createOnce(() => fs.mkdirSync(directory, { mode: 0o700 }));
  const info = fs.lstatSync(directory);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o7777) !== 0o700)
    throw new Error(`Unsafe migration coordination directory: ${directory}`);

  const file = path.join(directory, fileName(identity));
  // SQLite can open a journal from a killed owner. Check any sidecar before opening the database.
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const sidecar = file + suffix;
    const state = fs.lstatSync(sidecar, { throwIfNoEntry: false });
    if (state) checkPrivateFile(sidecar, state, uid);
  }
  // Only open a new inode here. SQLite owns all opens of an already-existing coordinator inode.
  // Exclusive creation will refuse a racing directory entry or dangling symlink without following it.
  if (!fs.lstatSync(file, { throwIfNoEntry: false }))
    createOnce(() => fs.closeSync(fs.openSync(file, 'wx', 0o600)));
  checkPrivateFile(file, fs.lstatSync(file), uid);
  return file;
}

/** Hold through reading/recovering the journal and releasing that attempt's filesystem guard. */
export function acquireMigrationExclusion(root: string): () => void {
  let db: Database.Database | undefined;
  let file: string | undefined;
  try {
    file = migrationCoordinatorPath(root);
    db = new Database(file, { timeout: 0, fileMustExist: process.getuid !== undefined });
    db.exec('BEGIN EXCLUSIVE');
    const owned = db;
    return () => {
      if (owned.open) owned.close();
    };
  } catch (error) {
    db?.close();
    if ((error as NodeJS.ErrnoException).code === 'SQLITE_BUSY')
      throw new Error(
        `Another migration owns this project or config at ${file}. Retry after it finishes.`
      );
    throw new Error(
      `Migration coordinator unavailable${file ? ` at ${file}` : ''}: ${(error as Error).message}`
    );
  }
}
