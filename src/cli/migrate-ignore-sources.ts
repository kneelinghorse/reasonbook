// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Names the lines in git's info/exclude and excludes file that name the record folder, which migrate leaves as they
// ABOUTME: are. s114-m06 replaced the refusals that lived here with the comparison of git's own answers (migrate-check.ts).
import fs from 'fs';
import path from 'path';
import { git, gitPath, type GitContext } from './migrate-git';

/** git's default excludes file: $XDG_CONFIG_HOME/git/ignore, else ~/.config/git/ignore. */
export function defaultExcludes(env: NodeJS.ProcessEnv): string | null {
  // Verifier B round 2: joined as git joins it, so a .. in the variable is walked as git opens it.
  if (env.XDG_CONFIG_HOME) return `${env.XDG_CONFIG_HOME}${path.sep}git${path.sep}ignore`;
  return env.HOME ? `${env.HOME}${path.sep}.config${path.sep}git${path.sep}ignore` : null;
}

/** core.excludesFile as the live repository resolves it: a relative value from the top level (round 8, note 2). */
export function configuredExcludes(context: GitContext): string | null {
  const value = Buffer.from(
    git(
      context.top,
      ['config', '--path', '--get', 'core.excludesFile'],
      context.env,
      undefined,
      [0, 1]
    ).replace(/\n$/, ''),
    'latin1'
  ).toString('utf8');
  return value ? path.resolve(context.top, value) : null;
}

const realPath = (file: string): string | null => {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return null;
  }
};

/**
 * Names the lines in info/exclude and core.excludesFile that name the record folder, which migrate
 * leaves as they are (settled item 8). s114-m06: whether the move changes what git ignores is the
 * comparison's to judge, so nothing here refuses.
 */
export function ignoreSourceNotes(context: GitContext, folder: string, left: string[]): void {
  const old = context.prefix + folder;
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const file of [
    gitPath(context, 'info/exclude'),
    configuredExcludes(context) ?? defaultExcludes(context.env),
  ]) {
    const real = file ? realPath(file) : null;
    // The file's bytes are matched against the folder's UTF-8 bytes, and shown decoded (round-2
    // verifier B, note 7).
    const text = real && fs.statSync(real).isFile() ? fs.readFileSync(real, 'latin1') : '';
    const bytes = Buffer.from(old, 'utf8').toString('latin1');
    const named = text
      .split('\n')
      .filter((line) =>
        new RegExp(`^!?(?:/|\\*\\*/)?${escape(bytes)}(?:/|$)`, context.ignorecase ? 'i' : '').test(
          line
        )
      )
      .map((line) => Buffer.from(line, 'latin1').toString('utf8'));
    if (named.length)
      left.push(
        `${real} names ${old}/ in ${named.length} line(s) that migrate does not edit (${named.join(', ')}); add an rbook/ line beside each if those files should stay ignored.`
      );
  }
}
