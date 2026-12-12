// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Resolves staged path aliases through worktree symlinks without rewriting index names.
// ABOUTME: An alias can still point to the old record after the move leaves its target dangling.
import fs from 'fs';
import path from 'path';

/** Paths use Latin-1 strings here so Git's original bytes reach lstat and readlink unchanged. */
export function indexLinkTargets(top: string) {
  const base = Buffer.from(top).toString('latin1');
  const links = new Map<string, string | null>();
  const resolved = new Map<string, string | null>([['', base]]);
  const separator = process.platform === 'win32' ? /[/\\]/ : '/';

  function readLink(file: string): string | null {
    if (links.has(file)) return links.get(file)!;
    const bytes = Buffer.from(file, 'latin1');
    let destination = null;
    try {
      if (fs.lstatSync(bytes, { throwIfNoEntry: false })?.isSymbolicLink())
        destination = fs.readlinkSync(bytes, { encoding: 'buffer' }).toString('latin1');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOTDIR' && code !== 'ENOENT') throw error;
    }
    links.set(file, destination);
    return destination;
  }

  function follow(file: string, depth = 0): string | null {
    const destination = readLink(file);
    if (destination === null) return file;
    if (depth >= 40) return null;
    const root = path.isAbsolute(destination) ? path.parse(destination).root : '';
    let current: string | null = root || path.dirname(file);
    // Resolve each symlink before processing a later '..' inside its target.
    for (const component of destination.slice(root.length).split(separator)) {
      if (!component || component === '.') continue;
      current =
        component === '..'
          ? path.dirname(current)
          : follow(path.join(current, component), depth + 1);
      if (current === null) return null;
    }
    return current;
  }

  function resolve(raw: string): string | null {
    if (resolved.has(raw)) return resolved.get(raw)!;
    const slash = raw.lastIndexOf('/');
    const parent = resolve(slash < 0 ? '' : raw.slice(0, slash));
    const file = parent === null ? null : follow(path.join(parent, raw.slice(slash + 1)));
    resolved.set(raw, file);
    return file;
  }

  return (components: readonly string[], followLeaf: boolean): string[] | undefined => {
    const raw = components.join('/');
    const parent = followLeaf ? undefined : resolve(components.slice(0, -1).join('/'));
    const followed = followLeaf
      ? resolve(raw)
      : parent && path.join(parent, components[components.length - 1]);
    if (!followed || followed === path.join(base, raw)) return;
    const relative = path.relative(base, followed);
    if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      return relative.split(path.sep).filter(Boolean);
  };
}
