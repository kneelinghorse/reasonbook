// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Checks for ambiguous names and file/directory collisions before a migration stages paths.
// ABOUTME: Git's index update can remove an existing file to make room for another path.
import type { GitContext } from './migrate-git';
import { foldIndexPath, indexPathIdentity, indexPathsMayAlias } from './migrate-index-inventory';

/** Full path, then its directory prefixes, all in Git's slash-delimited namespace. */
function prefixes(name: string): string[] {
  const parts = name.split('/');
  const paths = [name];
  while (parts.length > 1) {
    parts.pop();
    paths.push(parts.join('/'));
  }
  return paths;
}

export function checkMoveTargets(
  context: GitContext,
  existing: Iterable<string>
): (target: string) => string | undefined {
  const files = new Set<string>();
  const directories = new Map<string, string>();
  const folded = new Map<string, Set<string>>();
  const physical = new Map<string, Set<string>>();
  const measured = new Map<string, string | null>();
  const planned = new Set<string>();

  const identity = (name: string) => {
    let key = measured.get(name);
    if (key === undefined) {
      key = indexPathIdentity(context, name);
      measured.set(name, key);
    }
    return key;
  };

  const addToGroup = (groups: Map<string, Set<string>>, key: string, candidate: string) => {
    const group = groups.get(key);
    if (group) group.add(candidate);
    else groups.set(key, new Set([candidate]));
  };

  const remember = (paths: readonly string[]) => {
    files.add(paths[0]);
    for (const [depth, candidate] of paths.entries()) {
      if (depth && !directories.has(candidate)) directories.set(candidate, paths[0]);
      addToGroup(folded, foldIndexPath(candidate), candidate);
      const id = identity(candidate);
      if (id !== null) addToGroup(physical, id, candidate);
    }
  };
  for (const name of existing) remember(prefixes(name));

  return (target) => {
    if (planned.has(target)) return `multiple old paths would map to ${JSON.stringify(target)}`;
    const child = directories.get(target);
    if (child)
      return `${JSON.stringify(target)} would replace a directory containing the staged or planned path ${JSON.stringify(child)}`;
    const paths = prefixes(target);
    for (const [depth, prefix] of paths.entries()) {
      if (depth && files.has(prefix))
        return `${JSON.stringify(target)} would replace the file at ${JSON.stringify(prefix)} with a directory`;
      const id = identity(prefix);
      const alternatives = new Set(folded.get(foldIndexPath(prefix)));
      if (id !== null) for (const name of physical.get(id) ?? []) alternatives.add(name);
      for (const alternative of alternatives)
        if (alternative !== prefix && indexPathsMayAlias(context, alternative, prefix))
          return `${JSON.stringify(prefix)} has a possible alternate spelling in the index or planned moves at ${JSON.stringify(alternative)}`;
    }
    planned.add(target);
    remember(paths);
    return undefined;
  };
}
