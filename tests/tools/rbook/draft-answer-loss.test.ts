// SPDX-License-Identifier: Apache-2.0
// ABOUTME: A failed hook cannot let an earlier answer stand in for the operator's latest words.
// ABOUTME: Real SQLite locks and draft records verify refusal, decline retry and approval scope.

import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { onStop, prepareOffer } from '../../../src/cli/drafts-hook';
import * as hookStores from '../../../src/cli/drafts-hook-runtime';
import * as scan from '../../../src/cli/drafts-scan';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import {
  bindExcerpt,
  bindWindow,
  openDraftRuntime,
  openWindow,
  peekShown,
  pendingDeclines,
  readExcerpt,
  type DraftRuntime,
} from '../../../src/tools/rbook/draft-runtime';
import { harnessSessionHash } from '../../../src/tools/rbook/harness-session';
import { rbookDecisions } from '../../../src/tools/rbook/rbook-decisions';
import { setExternalSessionOwner } from '../../../src/tools/rbook/session-owner';
import { reidentifyRbookTestStore, seedRbookDb } from '../../helpers/seedRbookDb';

const SESSION = 'lost-answer';
const OTHER_SESSION = 'other-lost-answer';
const HASH = harnessSessionHash(SESSION);
const CHOICE = 'Keep the archive catalog in SQLite so indexing can continue during reads.';
const OTHER = 'Schedule the monthly payroll review on Tuesday when the accountant is present.';
const STANDING = 'Retention period: 30 days.';
const OLD_WORDS = 'Hmm, maybe.';
let tmp: string;
let root: string;
let file: string;
let now: number;
let saved: NodeJS.ProcessEnv;
let runtime: DraftRuntime;
let project: Database.Database;

beforeEach(() => {
  saved = { ...process.env };
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.RBOOK_AGENT_ROLE;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-answer-loss-'));
  process.env.RBOOK_CONFIG_DIR = path.join(tmp, 'config');
  root = path.join(tmp, 'project');
  file = seedRbookDb(root, { projectName: 'answer-loss' });
  reidentifyRbookTestStore(root);
  now = Date.now() - 10_000;
  project = new Database(file, { fileMustExist: true, timeout: 0 });
  runtime = openDraftRuntime(file, process.env, { timeoutMs: 0 })!;
  RbookDetector.resetInstance();
  setExternalSessionOwner(null);
  jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  jest.restoreAllMocks();
  runtime.close();
  project.close();
  setExternalSessionOwner(null);
  process.env = saved;
  RbookDetector.resetInstance();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function stop(reply: string, deadlineAtMs = Date.now() + 10_000) {
  return onStop({
    dbPath: file,
    env: process.env,
    rawSessionId: SESSION,
    reply,
    now: (now += 100),
    deadlineAtMs,
  });
}

function say(message: string, deadlineAtMs = Date.now() + 10_000) {
  return prepareOffer({
    dbPath: file,
    env: process.env,
    rawSessionId: SESSION,
    message,
    now: (now += 100),
    deadlineAtMs,
  });
}

function showedEarlierWords(words = OLD_WORDS) {
  stop(`Would record: ${CHOICE}\nWould record: ${OTHER}`);
  say(words);
  expect(readExcerpt(runtime, HASH, 1, now)?.message).toBe(words);
  expect(readExcerpt(runtime, HASH, 2, now)?.message).toBe(words);
  bindExcerpt(runtime, harnessSessionHash(OTHER_SESSION), [1], 'yes', 'approval', now);
  stop(`Would record: ${CHOICE}`);
}

async function recordFirst(session = SESSION) {
  setExternalSessionOwner(session);
  return rbookDecisions({ action: 'record', projectRoot: root, fromDraft: 'P1' });
}

function disregardFailure(action: () => unknown) {
  try {
    return action();
  } catch (error) {
    expect(error).toEqual(expect.objectContaining({ message: expect.any(String) }));
  }
}

function underLock(db: Database.Database, lock: 'IMMEDIATE' | 'EXCLUSIVE', action: () => void) {
  db.exec(`BEGIN ${lock}`);
  try {
    action();
  } finally {
    db.exec('ROLLBACK');
  }
}

it.each([
  'a spent deadline',
  'a project write lock',
  'a runtime write lock',
  'a runtime exclusive lock',
  'a project exclusive lock',
  'a project write I/O error',
  'a non-SQL write failure',
  'a deadline after opening the writer',
] as const)('a lost answer during %s revokes only the showing it answered', async (cause) => {
  showedEarlierWords();
  const answer = () => disregardFailure(() => say('continue', Date.now() + 30));
  if (cause === 'a spent deadline') disregardFailure(() => say('continue', Date.now() - 1));
  if (cause === 'a project write lock') underLock(project, 'IMMEDIATE', answer);
  if (cause === 'a runtime write lock') underLock(runtime.db, 'IMMEDIATE', answer);
  if (cause === 'a runtime exclusive lock') underLock(runtime.db, 'EXCLUSIVE', answer);
  if (cause === 'a project exclusive lock') underLock(project, 'EXCLUSIVE', answer);
  if (cause === 'a project write I/O error' || cause === 'a non-SQL write failure') {
    const openStore = hookStores.openStore;
    const error = new Error('fixture cannot open the writer');
    if (cause === 'a project write I/O error') Object.assign(error, { code: 'SQLITE_IOERR' });
    const spy = jest.spyOn(hookStores, 'openStore').mockImplementation((...args) => {
      if (!args[1]) throw error;
      return openStore(...args);
    });
    answer();
    spy.mockRestore();
  }
  if (cause === 'a deadline after opening the writer') {
    const openStore = hookStores.openStore;
    const clock = Date.now.bind(Date);
    let elapsed = false;
    const spy = jest.spyOn(hookStores, 'openStore').mockImplementation((...args) => {
      const db = openStore(...args);
      if (!args[1]) elapsed = true;
      return db;
    });
    const time = jest.spyOn(Date, 'now').mockImplementation(() => clock() + (elapsed ? 1000 : 0));
    answer();
    time.mockRestore();
    spy.mockRestore();
  }
  const result = await recordFirst();
  expect(result.error?.code).toBe('APPROVAL_REQUIRED');
  expect(readExcerpt(runtime, HASH, 1, now)).toBeNull();
  expect(readExcerpt(runtime, HASH, 2, now)?.message).toBe(OLD_WORDS);
  expect(readExcerpt(runtime, harnessSessionHash(OTHER_SESSION), 1, now)?.message).toBe('yes');
});

it.each(['deadline', 'runtime', 'runtime exclusive', 'project exclusive'] as const)(
  'a lost no during %s remains an id-only decline and is retried',
  async (cause) => {
    showedEarlierWords('yes');
    const answer = () => disregardFailure(() => say('no', Date.now() + 30));
    if (cause === 'deadline') disregardFailure(() => say('no', Date.now() - 1));
    if (cause === 'runtime') underLock(runtime.db, 'IMMEDIATE', answer);
    if (cause === 'runtime exclusive') underLock(runtime.db, 'EXCLUSIVE', answer);
    if (cause === 'project exclusive') underLock(project, 'EXCLUSIVE', answer);
    expect(pendingDeclines(runtime).map((row) => row.id)).toEqual([1]);
    // A decline protects the draft from an older approval in every session.
    expect((await recordFirst(OTHER_SESSION)).error?.code).toBe('DRAFT_NOT_PENDING');
    say('continue').commit();
    expect(project.prepare('SELECT id, outcome FROM proposals ORDER BY id').all()).toEqual([
      { id: 1, outcome: 'declined' },
      { id: 2, outcome: 'pending' },
    ]);
    expect(readExcerpt(runtime, HASH, 2, now)?.message).toBe('yes');
    expect(pendingDeclines(runtime)).toEqual([]);
  }
);

it.each(['yes', 'Yes. 30 days.'])(
  'a timely %s survives a harmless standing-line repeat',
  async (words) => {
    stop(`Would record (rule): ${STANDING}`);
    expect(say(words).reply).toBe('approval');
    const accepted = readExcerpt(runtime, HASH, 1, now);
    expect(accepted).toMatchObject({ message: words, reply: 'approval', late: false });
    stop(`Would record (rule): ${STANDING}`);
    expect(readExcerpt(runtime, HASH, 1, now)).toEqual(accepted);
    // Repetition can show a proposal again, but cannot reopen the former turn's recording window.
    expect(openWindow(runtime, HASH, now)).toEqual([]);
    expect((await recordFirst()).success).toBe(true);
  }
);

it.each(['deadline', 'project', 'runtime'] as const)(
  'a Stop which loses its showing at %s cannot make the next prompt answer the previous reply',
  async (cause) => {
    showedEarlierWords();
    const next = `Would record: ${OTHER}`;
    if (cause === 'deadline') disregardFailure(() => stop(next, Date.now() - 1));
    if (cause === 'project')
      underLock(project, 'IMMEDIATE', () => disregardFailure(() => stop(next)));
    if (cause === 'runtime')
      underLock(runtime.db, 'IMMEDIATE', () => disregardFailure(() => stop(next)));
    expect(say('yes').reply).toBeNull();
    expect((await recordFirst()).error?.code).toBe('APPROVAL_REQUIRED');
    expect(readExcerpt(runtime, HASH, 2, now)?.message).toBe(OLD_WORDS);
  }
);

it('refuses a fromDraft record while the runtime writer is still held', async () => {
  showedEarlierWords('yes');
  runtime.db.exec('BEGIN IMMEDIATE');
  try {
    disregardFailure(() => say('continue', Date.now() + 30));
    const result = await recordFirst();
    expect(result.error?.code).toBe('APPROVAL_REQUIRED');
    expect(project.prepare('SELECT outcome FROM proposals WHERE id = 1').pluck().get()).toBe(
      'pending'
    );
  } finally {
    runtime.db.exec('ROLLBACK');
  }
});

it('revokes only an older failed prompt even when a newer showing and answer share its time', async () => {
  showedEarlierWords();
  const at = now + 100;
  const sameMoment = {
    dbPath: file,
    env: process.env,
    rawSessionId: SESSION,
    deadlineAtMs: Date.now() + 10_000,
    now: at,
  };
  const failedRead = jest.spyOn(hookStores, 'openStore').mockImplementationOnce(() => {
    // This turn's preflight saw P1, but its read failed after another turn showed and approved P2.
    onStop({ ...sameMoment, reply: `Would record: ${OTHER}` });
    expect(prepareOffer({ ...sameMoment, message: 'yes' }).reply).toBe('approval');
    onStop({ ...sameMoment, reply: `Would record: ${OTHER}` });
    throw Object.assign(new Error('fixture lost the older prompt read'), { code: 'SQLITE_IOERR' });
  });
  expect(() => prepareOffer({ ...sameMoment, message: 'continue' })).toThrow('older prompt read');
  failedRead.mockRestore();
  expect(readExcerpt(runtime, HASH, 1, at)).toBeNull();
  expect(readExcerpt(runtime, HASH, 2, at)).toMatchObject({ message: 'yes', reply: 'approval' });
  expect(say('no').reply).toBe('decline');
  expect(project.prepare('SELECT id, outcome FROM proposals ORDER BY id').all()).toEqual([
    { id: 1, outcome: 'pending' },
    { id: 2, outcome: 'declined' },
  ]);
  expect((await recordFirst()).error?.code).toBe('APPROVAL_REQUIRED');
});

it('does not discard the committed showing if the later Stop scan fails', () => {
  showedEarlierWords();
  const failedScan = jest.spyOn(scan, 'scanSession').mockImplementationOnce(() => {
    throw new Error('fixture scan failure');
  });
  expect(() =>
    onStop({
      dbPath: file,
      env: process.env,
      rawSessionId: SESSION,
      deadlineAtMs: Date.now() + 10_000,
      now: (now += 100),
      transcriptPath: path.join(tmp, 'transcript.jsonl'),
      reply: `Would record: ${OTHER}`,
    })
  ).toThrow('fixture scan failure');
  expect(failedScan).toHaveBeenCalled();
  expect(say('yes').reply).toBe('approval');
  expect(readExcerpt(runtime, HASH, 2, now)).toMatchObject({ message: 'yes', reply: 'approval' });
});

it('does not trust older evidence if the pending marker is inaccessible', async () => {
  showedEarlierWords();
  disregardFailure(() => say('continue', Date.now() - 1));
  const marker = fs.readdirSync(runtime.lossDirectory).find((name) => name.endsWith('.json'))!;
  fs.unlinkSync(path.join(runtime.lossDirectory, marker));
  fs.symlinkSync(path.join(tmp, 'absent'), path.join(runtime.lossDirectory, marker));
  await expect(recordFirst()).rejects.toThrow('Unsafe missed draft turn');
  expect(project.prepare('SELECT outcome FROM proposals WHERE id = 1').pluck().get()).toBe(
    'pending'
  );
});

it('invalidates the previous showing after an exclusive project lock hides an ordinary Stop', async () => {
  showedEarlierWords();
  expect(project.pragma('journal_mode = DELETE', { simple: true })).toBe('delete');
  underLock(project, 'EXCLUSIVE', () => stop('The report is attached.'));
  expect(say('yes').reply).toBeNull();
  expect((await recordFirst()).error?.code).toBe('APPROVAL_REQUIRED');
});

it.each(['mkdir', 'publish'] as const)(
  'uses SQLite when %s of the independent marker fails',
  async (failure) => {
    showedEarlierWords('yes');
    const unavailable = Object.assign(new Error('fixture filesystem unavailable'), {
      code: 'ENOSPC',
    });
    const mkdir = fs.mkdirSync;
    const rename = fs.renameSync;
    const fault =
      failure === 'mkdir'
        ? jest.spyOn(fs, 'mkdirSync').mockImplementation((name, options) => {
            if (name === runtime.lossDirectory) throw unavailable;
            return mkdir(name, options);
          })
        : jest.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
            if (path.dirname(String(target)) === runtime.lossDirectory) throw unavailable;
            return rename(source, target);
          });
    expect(() => say(failure === 'mkdir' ? 'continue' : 'no', Date.now() - 1)).toThrow(
      'draft handling deadline exceeded'
    );
    expect(fault).toHaveBeenCalled();
    fault.mockRestore();
    if (failure === 'mkdir') {
      expect((await recordFirst()).error?.code).toBe('APPROVAL_REQUIRED');
    } else {
      expect(pendingDeclines(runtime).map((item) => item.id)).toEqual([1]);
      expect((await recordFirst(OTHER_SESSION)).error?.code).toBe('DRAFT_NOT_PENDING');
      say('continue');
      expect(project.prepare('SELECT outcome FROM proposals WHERE id = 1').pluck().get()).toBe(
        'declined'
      );
    }
    expect(readExcerpt(runtime, HASH, 2, now)?.message).toBe('yes');
  }
);

it.each([false, true])(
  'honors the earlier queued reply during SQLite recovery, project locked %s',
  (locked) => {
    showedEarlierWords('yes');
    expect(() => say('continue', Date.now() - 1)).toThrow('draft handling deadline exceeded');
    expect(
      fs.readdirSync(runtime.lossDirectory).filter((name) => name.endsWith('.json'))
    ).toHaveLength(1);
    if (locked) expect(project.pragma('journal_mode = DELETE', { simple: true })).toBe('delete');
    const rename = fs.renameSync;
    const fault = jest.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (path.dirname(String(target)) === runtime.lossDirectory)
        throw Object.assign(new Error('fixture filesystem unavailable'), { code: 'ENOSPC' });
      return rename(source, target);
    });
    try {
      const reply = () => disregardFailure(() => say('no', Date.now() - 1));
      if (locked) underLock(project, 'EXCLUSIVE', reply);
      else reply();
    } finally {
      fault.mockRestore();
    }
    expect(pendingDeclines(runtime)).toEqual([]);
    expect(runtime.db.prepare('SELECT COUNT(*) FROM deferred_decline_turns').pluck().get()).toBe(0);
    expect(readExcerpt(runtime, HASH, 1, now)).toBeNull();
    expect(readExcerpt(runtime, HASH, 2, now)?.message).toBe('yes');
    openDraftRuntime(file, process.env)!.close();
    expect(pendingDeclines(runtime)).toEqual([]);
    expect(project.prepare('SELECT outcome FROM proposals WHERE id = 1').pluck().get()).toBe(
      'pending'
    );
  }
);

it.each([
  [false, false],
  [true, false],
  [false, true],
])(
  'revokes older words while marker authority is unreadable, earlier reply queued %s, legacy runtime %s',
  (earlierQueued, legacy) => {
    showedEarlierWords('yes');
    if (legacy)
      runtime.db.exec(
        'DROP TABLE turn_order; DROP TABLE turn_history; DROP TABLE deferred_decline_turns'
      );
    if (earlierQueued)
      expect(() => say('continue', Date.now() - 1)).toThrow('draft handling deadline exceeded');
    const readdir = fs.readdirSync;
    const rename = fs.renameSync;
    const unavailable = Object.assign(new Error('fixture filesystem unavailable'), {
      code: 'EACCES',
    });
    const readFault = jest.spyOn(fs, 'readdirSync').mockImplementation((name, options) => {
      if (name === runtime.lossDirectory) throw unavailable;
      return readdir(name, options);
    });
    const writeFault = jest.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (path.dirname(String(target)) === runtime.lossDirectory) throw unavailable;
      return rename(source, target);
    });
    try {
      expect(() => say('no', Date.now() - 1)).toThrow('draft handling deadline exceeded');
    } finally {
      readFault.mockRestore();
      writeFault.mockRestore();
    }
    expect(
      runtime.db.prepare('SELECT 1 FROM excerpts WHERE session = ? AND draft_id = 1').get(HASH)
    ).toBeUndefined();
    expect(readExcerpt(runtime, HASH, 1, now)).toBeNull();
    expect(readExcerpt(runtime, HASH, 2, now)?.message).toBe('yes');
    expect(runtime.db.prepare('SELECT COUNT(*) FROM pending_declines').pluck().get()).toBe(0);
    openDraftRuntime(file, process.env)!.close();
    expect(pendingDeclines(runtime).map(({ id }) => id)).toEqual(earlierQueued ? [] : [1]);
  }
);

it.each([false, true])(
  'never binds an older no to a newer same-time showing, project busy %s',
  (busy) => {
    showedEarlierWords();
    const sameMoment = {
      dbPath: file,
      env: process.env,
      rawSessionId: SESSION,
      now: now + 100,
      deadlineAtMs: Date.now() + 10_000,
    };
    const openStore = hookStores.openStore;
    const interleaved = jest.spyOn(hookStores, 'openStore').mockImplementationOnce((...args) => {
      onStop({ ...sameMoment, reply: `Would record: ${OTHER}` });
      if (busy) project.exec('BEGIN IMMEDIATE');
      return openStore(...args);
    });
    try {
      disregardFailure(() => prepareOffer({ ...sameMoment, message: 'no' }));
    } finally {
      if (busy) project.exec('ROLLBACK');
      interleaved.mockRestore();
    }
    expect(project.prepare('SELECT id, outcome FROM proposals ORDER BY id').all()).toEqual([
      { id: 1, outcome: 'pending' },
      { id: 2, outcome: 'pending' },
    ]);
    expect(pendingDeclines(runtime).map((item) => item.id)).toEqual([1]);
    expect(say('yes').reply).toBe('approval');
    expect(readExcerpt(runtime, HASH, 2, now)?.message).toBe('yes');
  }
);

it('resolves a missed no to its original showing after an exclusive runtime hid that showing', () => {
  showedEarlierWords('yes');
  const sameMoment = {
    dbPath: file,
    env: process.env,
    rawSessionId: SESSION,
    now: now + 100,
    deadlineAtMs: Date.now() + 10_000,
  };
  runtime.db.exec('BEGIN EXCLUSIVE');
  const otherReader = new Database(runtime.path, { readonly: true, timeout: 0 });
  try {
    expect(() => otherReader.prepare('SELECT * FROM shown').all()).toThrow(/locked/);
  } finally {
    otherReader.close();
  }
  const testRead = jest.spyOn(hookStores, 'openStore').mockImplementationOnce(() => {
    runtime.db.exec('ROLLBACK');
    // A later Stop wins the SQLite writer after the earlier prompt failed to read P1.
    onStop({ ...sameMoment, reply: `Would record: ${OTHER}` });
    throw new Error('fixture interrupted the older prompt');
  });
  try {
    expect(() => prepareOffer({ ...sameMoment, message: 'no' })).toThrow(/older prompt/);
  } finally {
    testRead.mockRestore();
    if (runtime.db.inTransaction) runtime.db.exec('ROLLBACK');
  }
  expect(pendingDeclines(runtime).map((item) => item.id)).toEqual([1]);
  expect(readExcerpt(runtime, HASH, 1, now + 100)).toBeNull();
  expect(say('yes').reply).toBe('approval');
  expect(readExcerpt(runtime, HASH, 2, now)?.message).toBe('yes');
});

it('keeps a runtime-locked refusal attached after replacement of the same project file', async () => {
  showedEarlierWords('yes');
  underLock(runtime.db, 'IMMEDIATE', () => {
    disregardFailure(() => say('no', Date.now() + 30));
  });
  const original = fs.statSync(file).ino;
  project.close();
  fs.copyFileSync(file, file + '.replace');
  fs.renameSync(file + '.replace', file);
  expect(fs.statSync(file).ino).not.toBe(original);
  project = new Database(file, { fileMustExist: true, timeout: 0 });
  expect(pendingDeclines(runtime).map((item) => item.id)).toEqual([1]);
  expect((await recordFirst(OTHER_SESSION)).error?.code).toBe('DRAFT_NOT_PENDING');
  say('continue');
  expect(project.prepare('SELECT outcome FROM proposals WHERE id = 1').pluck().get()).toBe(
    'declined'
  );
});

it.each(['excerpt', 'window', 'showing'] as const)(
  'reads the %s and its turn stamp from one WAL snapshot',
  (evidence) => {
    stop(`Would record: ${CHOICE}\nWould record: ${OTHER}`);
    expect(runtime.db.pragma('journal_mode = WAL', { simple: true })).toBe('wal');
    const at = now + 100;
    const sameMoment = {
      dbPath: file,
      env: process.env,
      rawSessionId: SESSION,
      now: at,
      deadlineAtMs: Date.now() + 10_000,
    };
    if (evidence !== 'showing') bindWindow(runtime, HASH, [1], OLD_WORDS, 'other', at);
    if (evidence !== 'window') onStop({ ...sameMoment, reply: `Would record: ${CHOICE}` });
    expect(() =>
      prepareOffer({ ...sameMoment, message: 'continue', deadlineAtMs: Date.now() - 1 })
    ).toThrow('draft handling deadline exceeded');
    const reader = openDraftRuntime(file, process.env, { readonly: true })!;
    const prepare = reader.db.prepare.bind(reader.db);
    let completed = false;
    const interleave = jest.spyOn(reader.db, 'prepare').mockImplementation((sql) => {
      if (!completed && sql.startsWith('SELECT sequence FROM turn_order')) {
        completed = true;
        onStop({
          ...sameMoment,
          reply: `Would record: ${evidence === 'excerpt' ? CHOICE : OTHER}`,
        });
        if (evidence !== 'showing')
          expect(prepareOffer({ ...sameMoment, message: 'yes' }).reply).toBe('approval');
      }
      return prepare(sql);
    });
    try {
      if (evidence === 'excerpt') {
        expect(readExcerpt(reader, HASH, 1, at)).toBeNull();
        expect(readExcerpt(reader, HASH, 1, at)?.message).toBe('yes');
      }
      if (evidence === 'window') {
        expect(openWindow(reader, HASH, at)).toEqual([]);
        expect(openWindow(reader, HASH, at)).toEqual([2]);
      }
      if (evidence === 'showing') {
        expect(peekShown(reader, HASH, at)).toEqual([]);
        expect(peekShown(reader, HASH, at)).toEqual([2]);
      }
      expect(completed).toBe(true);
    } finally {
      interleave.mockRestore();
      reader.close();
    }
  }
);

it('reads a refusal from SQLite if recovery removes its marker during the scan', () => {
  showedEarlierWords('yes');
  underLock(runtime.db, 'IMMEDIATE', () => {
    disregardFailure(() => say('no', Date.now() + 30));
  });
  const marker = fs.readdirSync(runtime.lossDirectory).find((name) => name.endsWith('.json'))!;
  const target = path.join(runtime.lossDirectory, marker);
  const originalRead = fs.readFileSync;
  let replayed = false;
  const duringScan = jest.spyOn(fs, 'readFileSync').mockImplementation((fileName, options?) => {
    if (fileName === target && !replayed) {
      replayed = true;
      openDraftRuntime(file, process.env)!.close();
      expect(fs.existsSync(target)).toBe(false);
    }
    return originalRead(fileName, options);
  });
  try {
    const reader = openDraftRuntime(file, process.env, { readonly: true })!;
    try {
      expect(pendingDeclines(reader).map((decline) => decline.id)).toEqual([1]);
      expect(replayed).toBe(true);
    } finally {
      reader.close();
    }
  } finally {
    duringScan.mockRestore();
  }
});

it('revokes older words using the private runtime while the project and marker path are unavailable', async () => {
  showedEarlierWords('yes');
  expect(project.pragma('journal_mode = DELETE', { simple: true })).toBe('delete');
  const mkdir = fs.mkdirSync;
  const fault = jest.spyOn(fs, 'mkdirSync').mockImplementation((name, options) => {
    if (name === runtime.lossDirectory)
      throw Object.assign(new Error('fixture I/O error'), { code: 'EIO' });
    return mkdir(name, options);
  });
  try {
    underLock(project, 'EXCLUSIVE', () => disregardFailure(() => say('continue', Date.now() + 30)));
  } finally {
    fault.mockRestore();
  }
  expect(readExcerpt(runtime, HASH, 1, now)).toBeNull();
  expect((await recordFirst()).error?.code).toBe('APPROVAL_REQUIRED');
});

it('retains a refusal privately until a temporarily unreadable project can validate it', () => {
  showedEarlierWords('yes');
  expect(project.pragma('journal_mode = DELETE', { simple: true })).toBe('delete');
  const mkdir = fs.mkdirSync;
  const fault = jest.spyOn(fs, 'mkdirSync').mockImplementation((name, options) => {
    if (name === runtime.lossDirectory)
      throw Object.assign(new Error('fixture I/O error'), { code: 'EIO' });
    return mkdir(name, options);
  });
  try {
    underLock(project, 'EXCLUSIVE', () => disregardFailure(() => say('no', Date.now() + 30)));
  } finally {
    fault.mockRestore();
  }
  expect(pendingDeclines(runtime).map((item) => item.id)).toEqual([1]);
  expect(project.prepare('SELECT outcome FROM proposals WHERE id = 1').pluck().get()).toBe(
    'pending'
  );
  say('continue');
  expect(project.prepare('SELECT outcome FROM proposals WHERE id = 1').pluck().get()).toBe(
    'declined'
  );
});

it('preserves a project-exclusive refusal across replacement of the same project file', () => {
  showedEarlierWords('yes');
  expect(project.pragma('journal_mode = DELETE', { simple: true })).toBe('delete');
  underLock(project, 'EXCLUSIVE', () => disregardFailure(() => say('no', Date.now() + 30)));
  project.close();
  fs.copyFileSync(file, file + '.replace');
  fs.renameSync(file + '.replace', file);
  project = new Database(file, { fileMustExist: true, timeout: 0 });
  expect(pendingDeclines(runtime).map((item) => item.id)).toEqual([1]);
  say('continue');
  expect(project.prepare('SELECT outcome FROM proposals WHERE id = 1').pluck().get()).toBe(
    'declined'
  );
});
