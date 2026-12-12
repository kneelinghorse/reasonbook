// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Records a committed move in git's index as git mv does: exactly the tracked entries under the old
// ABOUTME: folder are renamed, with migrate's ignore edits in their blobs; the working tree is never touched.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { LEGACY } from '../intelligence/legacy-compat';
import { git, gitContext, gitPath, type GitContext, type IndexEntry } from './migrate-git';
import { recordIgnoreEdit, twinsOf } from './migrate-ignore';
import {
  foldIndexPath,
  gitIndex,
  indexPathIdentity,
  indexPathsMayAlias,
  inspectMoveIndex,
  readIndexFlags,
  type MoveIndexInventory,
} from './migrate-index-inventory';
import { checkIndexBatch, INDEX_INFO_ARGS } from './migrate-index-batch-check';
import { checkMoveTargets } from './migrate-index-targets';
import { blobForWording, noTrackedPaths, waiting, type OldPaths } from './migrate-index-warnings';

export { twinsOnlyInIndex } from './migrate-index-warnings';

export interface IndexOutcome {
  /** True when this index step finished or had no work tree. */
  readonly done: boolean;
  /** Why the step waits, when it does. */
  readonly pending: string[];
  readonly left: string[];
}

const REGULAR = new Set(['100644', '100755']);

function indexLocked(lock: string): string | undefined {
  if (fs.lstatSync(lock, { throwIfNoEntry: false }))
    return `the index is locked by ${lock}, which blocks every git command there; if no git command is running, remove it`;
}

/** Why the index step cannot run now (settled item 9); empty when it can. */
function pendingStates(context: GitContext, lock: string): string[] {
  const reasons: string[] = [];
  const locked = indexLocked(lock);
  if (locked) reasons.push(locked);
  for (const [name, what] of [
    ['MERGE_HEAD', 'a merge'],
    ['rebase-merge', 'a rebase'],
    ['rebase-apply', 'a rebase or am'],
    ['CHERRY_PICK_HEAD', 'a cherry-pick'],
    ['REVERT_HEAD', 'a revert'],
    ['BISECT_LOG', 'a bisect'],
  ])
    if (fs.existsSync(gitPath(context, name))) reasons.push(`${what} is in progress`);
  return reasons;
}

function indexDigest(file: string): string | null {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

const blob = (context: GitContext, sha: string) =>
  git(context.top, ['cat-file', 'blob', sha], context.env);

const hashBlob = (context: GitContext, text: string, write = false) =>
  git(
    context.top,
    ['hash-object', ...(write ? ['-w'] : []), '--stdin'],
    context.env,
    Buffer.from(text, 'latin1')
  ).trim();

/** Each apply decides the full exact rewrite before it passes one atomic batch to Git. */
export function recordMoveInIndex(
  root: string,
  env: NodeJS.ProcessEnv,
  folder: string = LEGACY.recordDirectory,
  firstRun = false,
  twinsOnDisk = true
): IndexOutcome {
  let old = folder;
  let oldPaths: OldPaths = 'unknown';
  try {
    const context = gitContext(root, env);
    if (!context) return { done: true, pending: [], left: [] };
    old = context.prefix + folder;
    const target = context.prefix + 'rbook';
    const index = gitPath(context, 'index');
    const lock = gitPath(context, 'index.lock');
    const original = indexDigest(index);
    const inventory = inspectMoveIndex(context, old, target);
    oldPaths = inventory.source.length
      ? 'tracked'
      : inventory.ambiguousSource.length
        ? 'unknown'
        : 'empty';
    const pending = [
      ...pendingStates(context, lock),
      ...inventory.ambiguousSource,
      ...inventory.ambiguousTarget,
      ...inventory.ambiguousAncestors,
    ];
    if (inventory.sourceGitlink)
      pending.push(
        `the index holds a possible submodule under ${old}/ at ${inventory.sourceGitlink}`
      );
    if (inventory.source.some((entry) => entry.path === old))
      pending.push(
        `the index already has a file at the old record directory ${JSON.stringify(old)}`
      );
    if (inventory.source.some((entry) => entry.stage !== '0'))
      pending.push(`an entry under ${old}/ has a merge conflict`);
    if (firstRun && inventory.target.length) {
      const names = new Set(inventory.target.map((entry) => entry.path));
      pending.push(
        `the index already held ${names.size} entr${names.size > 1 ? 'ies' : 'y'} at the new folder's name before the move, such as ${JSON.stringify([...names][0])}; remove any that are stale from the index (git rm --cached), move any you keep to another path in git, and retry`
      );
    }
    if (pending.length)
      return waiting(pending, old, oldPaths, inventory.ambiguousAncestors.length > 0);

    const targetParents = inventory.target
      .filter(({ path: file }) => file !== target && !file.startsWith(`${target}/`))
      .map((entry) => entry.path);
    const flags = readIndexFlags(context, [
      old,
      target,
      ...targetParents,
      ...inventory.ancestors.keys(),
    ]);
    const unread = [
      ...inventory.source.map((entry) => entry.path),
      ...inventory.target.map((entry) => entry.path),
      ...inventory.ancestors.keys(),
    ].find((file) => !flags.has(file));
    if (unread)
      return waiting(
        [`could not verify the staged flags for ${JSON.stringify(unread)}`],
        old,
        oldPaths
      );
    for (const entry of inventory.source) {
      const marked = flags.get(entry.path);
      if (marked?.length)
        return waiting(
          [`${entry.path} (${marked.join(', ')}) is flagged in the index`],
          old,
          oldPaths
        );
    }
    const batch = planIndexBatch(context, old, target, inventory, flags, twinsOnDisk);
    if (batch.pending.length) return waiting(batch.pending, old, oldPaths);
    const pendingWrite = applyIndexBatch(context, index, lock, original, batch);
    if (pendingWrite) return waiting([pendingWrite], old, oldPaths);

    return {
      done: true,
      pending: [],
      left: [
        ...(inventory.source.length
          ? [
              "Git's index records the move as renames. Commit the root .gitignore with the move, and do not stash, reset or restore the index before you commit: git reset or git restore --staged brings back the deletions an ordinary commit would make.",
            ]
          : [noTrackedPaths(old)]),
        ...batch.left,
      ],
    };
  } catch (error) {
    return waiting(
      [`git cannot verify or update the index (${(error as Error).message})`],
      old,
      oldPaths
    );
  }
}

interface IndexBatch {
  readonly additions: string[];
  readonly removals: string[];
  readonly blobs: Map<string, string>;
  readonly pending: string[];
  readonly left: string[];
}

function planIndexBatch(
  context: GitContext,
  old: string,
  target: string,
  inventory: MoveIndexInventory,
  flags: ReadonlyMap<string, readonly string[]>,
  twinsOnDisk: boolean
): IndexBatch {
  const batch: IndexBatch = {
    additions: [],
    removals: [],
    blobs: new Map(),
    pending: [],
    left: [],
  };
  const stagedTargets = new Map<string, IndexEntry[]>();
  for (const entry of inventory.target) {
    const group = stagedTargets.get(entry.path);
    if (group) group.push(entry);
    else stagedTargets.set(entry.path, [entry]);
  }
  const checkTarget = checkMoveTargets(context, stagedTargets.keys());
  const oldDatabase = `db/${LEGACY.databaseFile}`;
  const legacyTarget = `${target}/${oldDatabase}`;
  const legacyFold = foldIndexPath(legacyTarget);
  const legacyIdentity = indexPathIdentity(context, legacyTarget);
  const legacySpelling = (file: string) =>
    (foldIndexPath(file) === legacyFold ||
      (legacyIdentity !== null && indexPathIdentity(context, file) === legacyIdentity)) &&
    indexPathsMayAlias(context, file, legacyTarget);
  const legacyOccupant = [...stagedTargets.keys()].find(legacySpelling);
  const trackedSnapshots = inventory.source.some((entry) =>
    entry.path.startsWith(`${old}/db/snapshots/`)
  );
  for (const entry of inventory.source) {
    const rel = entry.path.slice(old.length + 1);
    if (rel === oldDatabase && legacyOccupant) {
      batch.pending.push(
        `the index at the new folder still holds the legacy database spelling ${JSON.stringify(legacyOccupant)}; reconcile the two database spellings before retrying`
      );
      continue;
    }
    if (rel !== oldDatabase && legacySpelling(`${target}/${rel}`)) {
      batch.pending.push(
        `the old indexed database path ${JSON.stringify(entry.path)} uses a possible alternate spelling`
      );
      continue;
    }
    const name = `${target}/${rel === oldDatabase ? 'db/rbook.sqlite' : rel}`;
    const collision = checkTarget(name);
    if (collision) {
      batch.pending.push(collision);
      continue;
    }
    let sha = entry.sha;
    let edited: string | undefined;
    if (rel === '.gitignore') {
      if (REGULAR.has(entry.mode)) {
        const original = blob(context, entry.sha);
        const transformed = recordIgnoreEdit(original, trackedSnapshots);
        if (transformed !== original) {
          edited = transformed;
          sha = hashBlob(context, transformed);
        }
        batch.left.push(`${name}: the index carries migrate's lines.`);
      } else
        batch.left.push(
          `${name}: migrate's lines are in the working tree only (mode ${entry.mode}); commit them, and do not restore the working tree before you do.`
        );
    }
    const existing = stagedTargets.get(name);
    if (existing) {
      const reason = incompatibleTarget(name, existing, entry.mode, sha, flags);
      if (reason) {
        batch.pending.push(reason);
        continue;
      }
    } else {
      batch.additions.push(`${entry.mode} ${sha} 0\t${name}`);
      if (edited !== undefined) batch.blobs.set(sha, edited);
    }
    batch.removals.push(`0 ${'0'.repeat(entry.sha.length)}\t${entry.path}`);
  }
  if (!batch.pending.length)
    planAncestorTwins(context, old, inventory.ancestors, flags, twinsOnDisk, batch);
  return batch;
}

function incompatibleTarget(
  name: string,
  target: readonly IndexEntry[],
  mode: string,
  sha: string,
  flags: ReadonlyMap<string, readonly string[]>
): string | undefined {
  if (target.length !== 1 || target[0].stage !== '0')
    return `the retry target ${JSON.stringify(name)} has a merge conflict or is not a unique stage-0 entry`;
  const marked = flags.get(name);
  if (marked?.length)
    return `the retry target ${JSON.stringify(name)} is flagged (${marked.join(', ')})`;
  if (target[0].mode !== mode || target[0].sha !== sha)
    return `the retry target ${JSON.stringify(name)} has a different staged mode or blob; reconcile it with the old index entry before retrying`;
}

function planAncestorTwins(
  context: GitContext,
  old: string,
  ancestors: ReadonlyMap<string, readonly IndexEntry[]>,
  flags: ReadonlyMap<string, readonly string[]>,
  twinsOnDisk: boolean,
  batch: IndexBatch
): void {
  for (const [file, entries] of ancestors) {
    if (!entries.length) continue;
    const dirRel = file.slice(0, -'.gitignore'.length);
    const rel = old.slice(dirRel.length);
    const [entry] = entries;
    const why = [
      ...(entries.length > 1 || entry.stage !== '0'
        ? [
            'it has a merge conflict; keep the /rbook/ lines when you resolve it, since git checkout --theirs or --ours drops them',
          ]
        : []),
      ...(REGULAR.has(entry.mode) ? [] : [`mode ${entry.mode}`]),
      ...(flags.get(file) ?? []),
    ];
    if (!why.length) {
      const twins = twinsOf(blob(context, entry.sha), rel, context.ignorecase);
      if (twins.added.length) {
        const sha = hashBlob(context, twins.text);
        batch.blobs.set(sha, twins.text);
        batch.additions.push(`${entry.mode} ${sha} 0\t${file}`);
        batch.left.push(`${file}: the index carries its rbook/ lines.`);
      }
    } else {
      // An unreadable promise-remote blob is irrelevant to a warning about worktree rules.
      const text = REGULAR.has(entry.mode) ? blobForWording(context, entry.sha) : null;
      if (text !== null && twinsOf(text, rel, context.ignorecase).added.length)
        batch.left.push(
          twinsOnDisk
            ? `${file}: its rbook/ lines are in the working tree only (${why.join('; ')}); commit them, and do not restore the working tree before you do.`
            : `${file}: git's index cannot carry its rbook/ lines (${why.join('; ')}), and the file lacks them until a later reasonbook migrate --apply writes them.`
        );
    }
  }
}

function applyIndexBatch(
  context: GitContext,
  index: string,
  lock: string,
  original: string | null,
  batch: IndexBatch
): string | undefined {
  const lines = [...batch.additions, ...batch.removals];
  const changed = () =>
    indexLocked(lock) ??
    (indexDigest(index) !== original
      ? 'git index changed while migrate planned the batch'
      : undefined);
  const stale = changed();
  if (stale || !lines.length) return stale;
  for (const [sha, text] of batch.blobs)
    if (hashBlob(context, text, true) !== sha)
      return 'git returned a different object ID for a planned ignore edit';
  const contents = Buffer.from(`${lines.join('\0')}\0`);
  const rejected = checkIndexBatch(context, index, contents);
  if (rejected) return rejected;
  const input = path.join(os.tmpdir(), `rbook-migrate-index-${process.pid}-${randomUUID()}`);
  fs.writeFileSync(input, contents, { mode: 0o600 });
  try {
    const fd = fs.openSync(input, 'r');
    try {
      const reason = changed();
      if (reason) return reason;
      gitIndex(context, [...INDEX_INFO_ARGS], fd);
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.rmSync(input, { force: true });
  }
}
