// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Finds the Claude Code settings scope Doctor can judge and reads its MCP server sources.
// ABOUTME: Uses filesystem markers and read-only JSON without invoking git or Claude.

import * as fs from 'fs';
import * as path from 'path';
import {
  configuredServerNames,
  isObject,
  readJson,
  readText,
  servers,
  type Read,
  type ServerEntry,
} from './doctor-read';
import { gitMarker } from './migrate-git';

export interface ClaudeProjectReadOptions {
  readonly home: string;
  readonly ancestorBoundary?: string;
}

export interface PluginSettingsSource {
  readonly file: string;
  readonly values: Readonly<Record<string, boolean>>;
}

export type ClaudeProjectScope =
  | { readonly checked: false; readonly localSettingsRoot: string | null }
  | {
      readonly checked: true;
      readonly pluginSettings: readonly PluginSettingsSource[];
      readonly servers: readonly ServerEntry[];
      readonly serverNames: readonly string[];
      readonly unread: readonly string[];
    };

function gitFileDestination(marker: string): string {
  const read = readText(marker);
  return read.ok ? (/^gitdir:[ \t]*(.+)/.exec(read.value)?.[1]?.trim() ?? '') : '';
}

function uncheckedSettingsRoot(root: string, gitRoot: string): string | null | undefined {
  const marker = path.join(gitRoot, '.git');
  const entry = fs.lstatSync(marker, { throwIfNoEntry: false });
  if (entry?.isDirectory()) return root === gitRoot ? undefined : gitRoot;
  const gitDir = entry?.isFile() ? gitFileDestination(marker) : '';
  if (gitDir.includes('/worktrees/')) {
    const standard = gitDir.search(/(?:^|\/)\.git\/worktrees\//);
    if (standard < 0) return null;
    const prefix = gitDir.slice(0, standard + Number(gitDir[standard] === '/'));
    return path.resolve(gitRoot, prefix);
  }
  if (gitDir.includes('/modules/') && root === gitRoot) return undefined;
  return root === gitRoot ? null : gitRoot;
}

function readProjectServers(root: string, boundary: string | undefined, own: Read<unknown>) {
  const entries: Record<string, unknown> = Object.create(null);
  const unread: string[] = [];
  for (let folder = root; folder !== boundary; folder = path.dirname(folder)) {
    const read = folder === root ? own : readJson(path.join(folder, '.mcp.json'));
    if (read.ok && isObject(read.value) && isObject(read.value.mcpServers)) {
      for (const name of configuredServerNames(read.value.mcpServers))
        if (!(name in entries)) entries[name] = read.value.mcpServers[name];
    } else if (!read.ok && !read.missing && folder !== root) unread.push(read.reason);
    if (path.dirname(folder) === folder) break;
  }
  return { servers: servers(entries), serverNames: Object.keys(entries), unread };
}

export function readClaudeProjectScope(
  root: string,
  options: ClaudeProjectReadOptions,
  pluginSettings: readonly PluginSettingsSource[],
  mcp: Read<unknown>
): ClaudeProjectScope {
  const boundary = options.ancestorBoundary && path.resolve(options.ancestorBoundary);
  const gitRoot = gitMarker(root, { boundary, ignore: path.resolve(options.home) });
  const localSettingsRoot = gitRoot ? uncheckedSettingsRoot(root, gitRoot) : undefined;
  if (localSettingsRoot !== undefined) return { checked: false, localSettingsRoot };
  return { checked: true, pluginSettings, ...readProjectServers(root, boundary, mcp) };
}
