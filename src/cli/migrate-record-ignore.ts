// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Plans record-specific Git ignore edits while preserving owner bytes and file permissions.
// ABOUTME: Keeps effective privacy rules and restores their precedence when a later negation can match.
import fs from 'fs';
import { LEGACY } from '../intelligence/legacy-compat';

/** The lines migrate appends to the record's own .gitignore, as 4.10.0 did (migrate-store.ts:265-276). */
const MIGRATE_LINES = [
  'db/*.sqlite',
  'db/*.sqlite-wal',
  'db/*.sqlite-shm',
  'db/snapshots/pre-migrate-*.sqlite',
];

/**
 * migrate's edit of the record's own .gitignore, one function wherever it is applied: the working
 * tree, the dry run's temporary repository and the index blob. A negation keeps its words: rewritten,
 * !db/cmos.sqlite.bak would re-include every db/*.sqlite.bak (round 8, note 1). db/snapshots/ joins,
 * as the seed has it, only when no file under it is tracked (settled item 8).
 */
export function recordIgnoreEdit(original: string, trackedSnapshots: boolean): string {
  return recordIgnoreRules(original, trackedSnapshots).text;
}

function recordIgnoreRules(original: string, trackedSnapshots: boolean) {
  const lines = original.split('\n').map((line, index) => {
    const rule = ignoreRule(line, index);
    return rule.startsWith('!') || rule.startsWith('#')
      ? line
      : line.split(`db/${LEGACY.databaseFile}`).join('db/*.sqlite');
  });
  const added = [...MIGRATE_LINES, ...(trackedSnapshots ? [] : ['db/snapshots/'])].filter(
    (pattern) => !recordRuleStillApplies(lines, pattern)
  );
  const text = lines.join('\n');
  const suffix = added.length
    ? `${text && !text.endsWith('\n') ? '\n' : ''}${added.join('\n')}\n`
    : '';
  return { text: text + suffix, added };
}

/** Git reads .gitignore files bytewise except for a first-line UTF-8 byte-order mark and CRLF. */
function ignoreRule(line: string, index: number): string {
  return (index === 0 ? line.replace(/^\u00ef\u00bb\u00bf/, '') : line).replace(/\r$/, '');
}

/** Git's last matching rule wins. Reuse an existing privacy rule if no later negation can
 * match the path it ignores, including on a case-folding worktree. */
function recordRuleStillApplies(lines: readonly string[], pattern: string): boolean {
  const segments = pattern.replace(/\/$/, '').split('/');
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = ignoreRule(lines[index], index);
    if (line === pattern) return true;
    if (line.startsWith('!') && negationMayOverride(segments, line.slice(1))) return false;
  }
  return false;
}

function negationMayOverride(privacy: readonly string[], negation: string): boolean {
  const rule = negation.replace(/ +$/, '').replace(/\/$/, '').toLowerCase();
  const parts = rule
    .replace(/^\//, '')
    .split('/')
    .map((part) => (/^\*{2,}$/.test(part) ? '**' : part));
  // Keep the privacy rule last when Git syntax we cannot classify might match it.
  if (parts.some((part) => !/^[\w.*-]+$/.test(part))) return true;
  if (!rule.includes('/')) return globMayOverlap(privacy[privacy.length - 1], parts[0]);

  // Git can match across slashes with embedded consecutive stars. For example,
  // d**/pre-migrate-*.sqlite can match a backup under db/snapshots/. Use only complete
  // literal prefix components and the final basename's literal suffix. Git can skip
  // the slash following repeated stars, so a longer suffix spanning a slash is unsafe.
  if (parts.some((part) => part !== '**' && part.includes('**'))) {
    const prefix = parts.slice(
      0,
      parts.findIndex((part) => part.includes('*'))
    );
    const basename = parts[parts.length - 1];
    const suffix = basename.slice(basename.lastIndexOf('*') + 1);
    return (
      prefix.length <= privacy.length &&
      prefix.every((part, i) => globMayOverlap(privacy[i], part)) &&
      globMayOverlap(privacy[privacy.length - 1], `*${suffix}`)
    );
  }

  // Slash-bearing patterns are relative to this .gitignore. A descendant's own negation
  // cannot unignore it through a directory Git has excluded.
  const firstGlobstar = parts.indexOf('**');
  if (firstGlobstar === -1)
    return (
      parts.length === privacy.length && parts.every((part, i) => globMayOverlap(privacy[i], part))
    );
  const prefix = parts.slice(0, firstGlobstar);
  const suffix = parts.slice(parts.lastIndexOf('**') + 1);
  return (
    prefix.length + suffix.length <= privacy.length &&
    prefix.every((part, i) => globMayOverlap(privacy[i], part)) &&
    suffix.every((part, i) => globMayOverlap(privacy[privacy.length - suffix.length + i], part))
  );
}

/** Disjoint fixed prefixes or suffixes prove simple `*` patterns cannot match the same name. */
function globMayOverlap(privacy: string, negative: string): boolean {
  const privacyParts = privacy.split('*');
  const negativeParts = negative.split('*');
  if (privacyParts.length === 1 && negativeParts.length === 1) return privacy === negative;
  const privacyStart = privacyParts[0];
  const negativeStart = negativeParts[0];
  const privacyEnd = privacyParts[privacyParts.length - 1];
  const negativeEnd = negativeParts[negativeParts.length - 1];
  return (
    (privacyStart.startsWith(negativeStart) || negativeStart.startsWith(privacyStart)) &&
    (privacyEnd.endsWith(negativeEnd) || negativeEnd.endsWith(privacyEnd))
  );
}

/** Read the record's ignore file without following a link, and apply the ancestor writer's
 * write-permission rule before a move needs to create a guard or backup. */
export function planRecordIgnore(file: string, trackedSnapshots: boolean) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) return null;
  if (stat && !stat.isFile())
    throw new Error(`Refusing to change ${file}: it is not a regular file.`);
  const before = stat ? fs.readFileSync(file) : null;
  const original = before?.toString('latin1') ?? '';
  const { text, added } = recordIgnoreRules(original, trackedSnapshots);
  const changed = text !== original;
  if (stat && changed) {
    if (!(stat.mode & 0o222) || (stat.uid === process.getuid?.() && !(stat.mode & 0o200)))
      throw new Error(
        `Refusing to change ${file}: it is read-only. Restore write permission before retrying.`
      );
    fs.accessSync(file, fs.constants.W_OK);
  }
  return {
    before,
    after: changed ? Buffer.from(text, 'latin1') : null,
    mode: stat ? stat.mode & 0o7777 : 0o644,
    added,
  };
}
