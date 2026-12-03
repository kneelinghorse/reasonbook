// SPDX-License-Identifier: Apache-2.0
// ABOUTME: migrate's dry run, which writes nothing: what the apply would refuse now, git's answers before the move with
// ABOUTME: what they predict, and the backstop, read in a temporary repository holding every ignore source the move will have.
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { RbookToolResult } from '../tools/rbook/types';
import type { MigrationResult } from './migrate';
import { git, gitPath } from './migrate-git';
import { configuredExcludes } from './migrate-ignore-sources';
import {
  exposureRefusal,
  ignoredNow,
  judge,
  planIgnores,
  recordIgnoreEdit,
  type IgnorePlan,
} from './migrate-ignore';
import {
  assertNoOpenFiles,
  assertProjectServerVersion,
  modernClientProblems,
  recordProcessProblems,
} from './migrate-guard';
import { mayHaveSynced } from './migrate-store';
import { shown } from './migrate-twins';
import { checkBefore, checkNotes, predicted, type Check } from './migrate-check';

/** A check's refusal as a line of the dry run's list, or none. */
function wouldRefuse(check: () => void): string[] {
  try {
    check();
    return [];
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
}

export interface PreviewInput {
  readonly root: string;
  readonly env: NodeJS.ProcessEnv;
  /** The caller's working folder, for the check's second pair. */
  readonly cwd: string;
  readonly home: string;
  readonly willMove: boolean;
  readonly checkProcesses: boolean;
  /** The old record folder and its store. */
  readonly old: string;
  readonly dbPath: string;
  /** The documents the move would edit, and what their edit leaves. */
  readonly documents: readonly string[];
  readonly documentsLeft: readonly string[];
  readonly progress?: (line: string) => void;
}

/**
 * The dry run (s108-m05, s109-m01, s114-m06): blocked lists what the apply would refuse now, a git
 * failure, the record's own exposing rules and a submodule in the folder among it; predicted lists
 * what the apply's comparison may refuse over, from the files git names before the move.
 */
export function previewMove(input: PreviewInput): RbookToolResult<MigrationResult> {
  const { root, env, willMove } = input;
  let ignores: IgnorePlan | undefined;
  let check: Check | undefined;
  const gitBlocked = willMove
    ? wouldRefuse(() => {
        ignores = planIgnores(root, env);
        check = checkBefore({
          root,
          folder: ignores.folder,
          env,
          cwd: input.cwd,
          top: ignores.git?.top,
          progress: input.progress,
        });
        const exposed = dryBackstop(root, ignores);
        if (exposed.length) throw new Error(exposureRefusal(exposed));
      })
    : [];
  const twins = (ignores?.chain ?? []).flatMap((link) =>
    link.added.map((line) => `${link.file}: ${shown(line)}`)
  );
  const blocked = [
    ...wouldRefuse(() => assertProjectServerVersion(root, willMove)),
    ...(willMove
      ? [
          ...modernClientProblems(input.home).map((problem) => problem.message),
          ...(input.checkProcesses
            ? recordProcessProblems(mayHaveSynced(input.dbPath) ? 'shared' : 'pre-guard').map(
                (problem) => problem.message
              )
            : []),
          ...wouldRefuse(() =>
            assertNoOpenFiles(input.old, undefined, { refuseSlowWarnings: true })
          ),
          ...gitBlocked,
        ]
      : []),
  ];
  const checked = check?.pairs.length ? check : undefined;
  return {
    success: true,
    data: {
      dryRun: true,
      moved: false,
      changed: [
        ...(willMove ? [`${input.old} -> ${path.join(root, 'rbook')}`] : []),
        ...(ignores?.chain ?? []).filter((link) => link.added.length).map((link) => link.file),
        ...input.documents,
      ],
      left: [
        ...(ignores?.left ?? []),
        ...(checked
          ? [
              "The apply compares git's answers after the rename with those before it, and renames the record back if they differ.",
              ...checkNotes(checked, root),
            ]
          : []),
        ...input.documentsLeft,
      ],
      blocked,
      ...(willMove ? { twins, predicted: checked ? predicted(checked, root) : [] } : {}),
    },
  };
}

/** Every regular-file .gitignore on disk inside a folder, self-ignoring ones included (A7, note 1). */
function nestedIgnores(folder: string, rel = ''): string[] {
  const found: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(folder, rel), { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name !== '.git') found.push(...nestedIgnores(folder, next));
    } else if (entry.name === '.gitignore' && entry.isFile()) found.push(next);
  }
  return found;
}

/**
 * The dry run's backstop, which writes nothing to see (settled item 8): a temporary repository holds
 * every ignore source the move will have, as the move will write it, with the live repository's
 * info/exclude, resolved core.excludesFile and effective core.ignorecase; its git runs in the live
 * environment, so git's default excludes file is the same. Both answers are read there.
 */
export function dryBackstop(root: string, plan: IgnorePlan): string[] {
  const context = plan.git;
  if (!context) return [];
  const old = context.prefix + plan.folder;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-migrate-dry-'));
  try {
    const template = path.join(scratch, 'template');
    const repo = path.join(scratch, 'repo');
    fs.mkdirSync(template);
    fs.mkdirSync(repo);
    git(repo, ['init', '-q', `--template=${template}`], context.env);
    git(repo, ['config', 'core.ignorecase', context.ignorecase ? 'true' : 'false'], context.env);
    const excludes = configuredExcludes(context);
    if (excludes) git(repo, ['config', 'core.excludesFile', excludes], context.env);
    const exclude = gitPath(context, 'info/exclude');
    if (fs.existsSync(exclude)) {
      fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
      fs.copyFileSync(exclude, path.join(repo, '.git', 'info', 'exclude'));
    }
    const put = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), text, 'latin1');
    };
    for (const link of plan.chain)
      if (link.after !== null) put(`${link.dirRel}.gitignore`, link.after);
    const record = path.join(root, plan.folder);
    for (const rel of nestedIgnores(record))
      if (rel !== '.gitignore')
        put(`${old}/${rel}`, fs.readFileSync(path.join(record, rel), 'latin1'));
    const own = path.join(record, '.gitignore');
    const stat = fs.lstatSync(own, { throwIfNoEntry: false });
    // The move writes migrate's lines into a regular file or a new one, never through a link.
    if (!stat || stat.isFile())
      put(
        `${old}/.gitignore`,
        recordIgnoreEdit(stat ? fs.readFileSync(own, 'latin1') : '', plan.trackedSnapshots)
      );
    return judge(repo, context, old, ignoredNow(context, old));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
