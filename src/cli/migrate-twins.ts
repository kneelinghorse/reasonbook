// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Writes migrate's rbook/ twins into the .gitignore files above the record and puts them back, each
// ABOUTME: file replaced whole through a temporary file, so a cut leaves its old bytes or its new ones.
import fs from 'fs';
import { createHash } from 'crypto';
import { inspectIgnoreTwins, type ChainFile, type IgnorePlan } from './migrate-ignore';

export interface AncestorTwinEvidence {
  readonly dirRel: string;
  readonly added: readonly string[];
  readonly afterSha256: string;
  readonly writtenBytes: number;
}

/** Evidence for the changes after writeTwins has successfully written its entire plan. */
export function twinEvidence(plan: IgnorePlan): AncestorTwinEvidence[] {
  return plan.chain.flatMap(({ dirRel, after, added }) =>
    after !== null && added.length
      ? [{ dirRel, added, afterSha256: ignoreHash(after), writtenBytes: after.length }]
      : []
  );
}

const ignoreHash = (text: string): string =>
  createHash('sha256').update(text, 'latin1').digest('hex');

/** Reports surviving twins without attributing an old checkout's already-matching lines to migrate. */
export function interruptedTwinNotes(
  root: string,
  env: NodeJS.ProcessEnv,
  folder: string,
  evidence: readonly AncestorTwinEvidence[] | undefined
): string[] {
  try {
    return inspectIgnoreTwins(root, env, folder).flatMap(
      ({ file, dirRel, before, matching, added }) => {
        if (before === null) return [];
        const present = new Set(before.split('\n'));
        const journal: AncestorTwinEvidence | undefined = Array.isArray(evidence)
          ? evidence.find((entry) => entry?.dirRel === dirRel && Array.isArray(entry.added))
          : undefined;
        const inserted = Array.isArray(journal?.added)
          ? journal.added.filter((line: unknown): line is string => typeof line === 'string')
          : [];
        // Also allow an unrelated append. The prefix must still be the exact bytes of the edit.
        const verified =
          journal &&
          Number.isSafeInteger(journal.writtenBytes) &&
          journal.writtenBytes > 0 &&
          ignoreHash(before.slice(0, journal.writtenBytes)) === journal.afterSha256;
        const known = new Set(verified ? inserted.filter((line) => present.has(line)) : []);
        const possible = [...new Set([...matching, ...added, ...inserted])].filter(
          (line) => present.has(line) && !known.has(line)
        );
        return [
          ...(known.size
            ? [
                `${file} still has the rbook/ lines migrate added (${[...known].map(shown).join(', ')}).`,
              ]
            : []),
          ...(possible.length
            ? [
                `${file} has matching rbook/ lines (${possible.map(shown).join(', ')}); they may have already been present.`,
              ]
            : []),
        ];
      }
    );
  } catch (error) {
    return [
      `Could not check for surviving ancestor ignore rules above ${root}: ${(error as Error).message}`,
    ];
  }
}

/**
 * Verifier B round 2: a .gitignore is replaced whole, through a temporary file renamed over it with its
 * mode, so a process killed mid-write leaves its old bytes or its new ones, never an empty file.
 */
function replaceFile(file: string, text: string): void {
  // A file the owner cannot write still refuses, as an in-place write would.
  fs.accessSync(file, fs.constants.W_OK);
  const temporary = `${file}.rbook-${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, text, 'latin1');
    fs.chmodSync(temporary, fs.statSync(file).mode & 0o7777);
    fs.renameSync(temporary, file);
  } catch (error) {
    // s114-m04 (case 7): a replace that fails takes its temporary file with it, or says it stayed.
    try {
      fs.rmSync(temporary, { force: true });
    } catch (cleanup) {
      throw new Error(
        `${(error as Error).message}; its temporary file ${temporary} stayed (${(cleanup as Error).message})`
      );
    }
    throw error;
  }
}

export interface WrittenTwins {
  readonly file: string;
  readonly before: string;
  readonly after: string;
}

/**
 * Writes the twins planned for each regular .gitignore, after comparing it with what the plan read,
 * so a concurrent edit is never written over (settled item 8). `recordMoved` is true on a retry, whose
 * record an earlier run moved, and words what it says to match (s114-m04, the build critic, round 1,
 * finding 2).
 */
export function writeTwins(plan: IgnorePlan, recordMoved = false): WrittenTwins[] {
  const due = plan.chain.filter(
    (link): link is ChainFile & { before: string; after: string } =>
      link.before !== null && link.after !== null && link.added.length > 0
  );
  // Every file is compared before any is written, so a refusal leaves none twinned (build critic B,
  // round 1, note 4).
  for (const link of due)
    if (fs.readFileSync(link.file, 'latin1') !== link.before)
      throw new Error(
        recordMoved
          ? `${link.file} changed while migrate was writing its rbook/ lines, so migrate wrote none. Retry once it is saved.`
          : `${link.file} changed while migrate was moving the record; nothing was moved. Retry once it is saved.`
      );
  const written: WrittenTwins[] = [];
  try {
    for (const link of due) {
      replaceFile(link.file, link.after);
      written.push({ file: link.file, before: link.before, after: link.after });
    }
  } catch (error) {
    // A write that fails puts back the files written before it (round-2 verifier B, note 3); the
    // refusal keeps its own cause and names each file it could not put back (round 3, note 2).
    const left = restoreTwins(written, recordMoved);
    throw left.length ? new Error([(error as Error).message, ...left].join(' ')) : error;
  }
  return written;
}

/**
 * s114-m04 (case 6): what a retry says while the twins wait, each command with its own harm. git add -A
 * commits files under rbook/ that the old folder's rules ignore. git commit -a commits no untracked
 * file; its harm is to the .gitignore files whose index entry holds rbook/ lines the file on disk lacks
 * (`onlyInIndex`, from twinsOnlyInIndex), which it commits without them, and it is named only for
 * those. A move the index step has not recorded is that step's line to warn about. Outside a work tree
 * (`onlyInIndex` null) there is no git command to warn about.
 */
export function twinsWaitingNote(
  folder: string,
  reason: string,
  onlyInIndex: readonly string[] | null
): string {
  const note = `migrate could not give the .gitignore files above the record the rbook/ twins of their rules naming ${folder}/ (${reason}); a later reasonbook migrate --apply writes them.`;
  if (onlyInIndex === null) return note;
  const one = onlyInIndex.length === 1;
  const commitAll = onlyInIndex.length
    ? `, or with git commit -a, which could commit ${onlyInIndex.join(', ')} as ${one ? 'it is' : 'they are'} on disk, without the rbook/ lines git's index holds for ${one ? 'it' : 'them'}`
    : '';
  return `${note} Until then, do not commit with git add -A, which would commit files under rbook/ that those rules ignore under ${folder}/${commitAll}.`;
}

/** A twin as the owner reads it: the file's bytes, which are UTF-8, decoded. */
export const shown = (line: string): string => Buffer.from(line, 'latin1').toString('utf8');

/**
 * Puts back each file's bytes from before its twins, unless it changed since; returns what was left.
 * s114-m04 (case 7): a file it cannot put back is named, and every other file is still put back. A
 * file left with its rbook/ lines is told to drop them only when the record did not move: on a retry
 * (`recordMoved`) the moved record needs them.
 */
export function restoreTwins(written: readonly WrittenTwins[], recordMoved = false): string[] {
  const advice = recordMoved
    ? 'keep those lines, which the moved record needs'
    : 'remove those lines, since the record did not move';
  const left: string[] = [];
  for (const { file, before, after } of written) {
    try {
      if (fs.readFileSync(file, 'latin1') === after) replaceFile(file, before);
      else
        left.push(
          `${file} changed after migrate added its rbook/ lines, so migrate left it as it is; ${advice}.`
        );
    } catch (error) {
      left.push(
        `migrate could not put back ${file} (${(error as Error).message}), so it keeps its rbook/ lines; ${advice}.`
      );
    }
  }
  return left;
}
