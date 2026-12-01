// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Resolves the MCP startup review threshold for CLI readers.
// ABOUTME: Prompt recall can bound that read to its optional annotation budget.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDirectoryEdition } from '../edition';
import { fillFromEnvFile, getSetting, settingNames } from '../intelligence/legacy-compat';
import {
  RECALL_DUE_DEADLINE,
  RECALL_DUE_UNAVAILABLE,
  type PromptReviewThreshold,
} from '../tools/rbook/prompt-recall-lifecycle';
import { resolveThreshold } from '../tools/rbook/staleness-detection';
import { oneLine } from '../utils/one-line';
import type { CliIo } from './core';

const MAX_HOOK_ENV_BYTES = 64 * 1024;
const MAX_HOOK_ENV_WAIT_MS = 15;

function startupEnvFile(io: CliIo): string {
  const root = getSetting('RBOOK_PROJECT_ROOT', io.env) ?? path.resolve(__dirname, '..', '..');
  return path.resolve(io.cwd, root, '.env');
}

async function readHookEnvFile(file: string, expiresAtMs: number): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof fs.promises.open>>;
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    if (Date.now() >= expiresAtMs) return undefined;
    const stat = await handle.stat();
    if (Date.now() >= expiresAtMs) return undefined;
    if (!stat.isFile() || stat.size > MAX_HOOK_ENV_BYTES)
      throw new Error('Startup settings are unsafe to read in the prompt hook');
    // Bound the read even if the file grows after fstat.
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw new Error('Startup settings changed during the prompt hook');
    return bytes.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Load the same startup setting as the MCP server, independently of the store being read. */
export function reviewThresholdForCli(io: CliIo): number {
  const env = { ...io.env };
  if (!isDirectoryEdition(env)) {
    const envFile = startupEnvFile(io);
    try {
      if (fs.existsSync(envFile)) fillFromEnvFile(env, fs.readFileSync(envFile, 'utf8'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      io.stderr(oneLine(`Reasonbook could not read startup settings at ${envFile}. ${message}`));
    }
  }
  return resolveThreshold(undefined, env);
}

/** Start the optional settings read alongside draft preparation, off the deadline's delivery path. */
export async function preparePromptReviewThreshold(
  io: CliIo,
  deadlineAtMs: number
): Promise<PromptReviewThreshold> {
  const env = { ...io.env };
  const [current] = settingNames('RBOOK_STALENESS_THRESHOLD_SPRINTS');
  // A current setting already in the environment wins. A legacy setting can yield to the file.
  if (env[current] !== undefined || isDirectoryEdition(env))
    return resolveThreshold(undefined, env);
  const now = Date.now();
  const waitMs = Math.min(MAX_HOOK_ENV_WAIT_MS, deadlineAtMs - now - MAX_HOOK_ENV_WAIT_MS);
  if (waitMs <= 0) return RECALL_DUE_DEADLINE;
  const expiresAtMs = now + waitMs;
  const work = readHookEnvFile(startupEnvFile(io), expiresAtMs).then(
    (content): PromptReviewThreshold => {
      if (Date.now() >= expiresAtMs) return RECALL_DUE_DEADLINE;
      if (content !== undefined) fillFromEnvFile(env, content);
      return resolveThreshold(undefined, env);
    },
    (): typeof RECALL_DUE_UNAVAILABLE => RECALL_DUE_UNAVAILABLE
  );
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<typeof RECALL_DUE_DEADLINE>((resolve) => {
    timer = setTimeout(() => resolve(RECALL_DUE_DEADLINE), waitMs);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}
