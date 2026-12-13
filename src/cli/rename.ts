// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Rename an owned project's dashboard and local identity, with a read-only preview by default.
// ABOUTME: Report each confirmed step so a project veto leaves the remote-first rename retryable.

import path from 'path';
import { parseArgs, resolveCliProject, type CliIo } from './core';
import { renamePreflight } from './rename-preflight';
import { localRenamed, writeRenameLocal } from './rename-local';
import { ProjectGraphRegistry } from '../intelligence/project-graph-registry';
import { withUploadLease } from '../tools/rbook/dashboard-upload';
import { attemptDashboardUpload } from '../tools/rbook/dashboard-upload-attempt';
import {
  assertUploadSource,
  requireUploadSource,
  uploadPolicyRefusal,
  uploadErrorDetail,
  type UploadSource,
  UploadPolicyError,
} from '../tools/rbook/dashboard-upload-policy';
import { isReadOnlyAgentSession } from '../tools/rbook/read-only-agent-guard';
import { boundErrorFields } from '../tools/rbook/error-bounds';
import type { RbookToolResult } from '../tools/rbook/types';

interface RenameResult {
  readonly dryRun: boolean;
  readonly message: string;
  readonly name: string;
  readonly slug: string;
  readonly address: string;
}

export async function runRename(argv: readonly string[], io: CliIo): Promise<number> {
  let source: UploadSource | undefined;
  let remoteChanged = false;
  let localChanged = false;
  let registryChanged = false;
  let localError: unknown;
  let retry = 'reasonbook rename --name <name> --slug <slug> --apply';
  let result: RbookToolResult<RenameResult>;
  try {
    const { flags } = parseArgs(argv);
    const seen = new Set<string>();
    for (const arg of argv.filter((value) => value.startsWith('--'))) {
      const flag = arg.slice(2).split('=')[0];
      if (seen.has(flag)) throw new Error(`Repeated --${flag}; supply it once.`);
      seen.add(flag);
    }
    for (const key of ['name', 'slug'])
      if (!flags[key] || flags[key] === 'true') throw new Error(`--${key} requires a value.`);
    if (flags['project-root'] === 'true') throw new Error('--project-root requires a directory.');
    if (flags.apply !== undefined && flags.apply !== 'true')
      throw new Error('--apply is a boolean flag.');
    if (flags.apply && isReadOnlyAgentSession(io.env))
      throw new Error('A read-only session cannot apply a rename.');
    const name = flags.name,
      slug = flags.slug;
    const resolution = resolveCliProject({
      env: io.env,
      cwd: io.cwd,
      projectRootArg: flags['project-root']
        ? path.resolve(io.cwd, flags['project-root'])
        : undefined,
    });
    if (resolution.kind !== 'store')
      throw new Error('No Reasonbook store was found; select its folder with --project-root.');
    const { projectRoot: root, dbPath } = resolution;
    retry = `reasonbook rename --name ${JSON.stringify(name)} --slug ${JSON.stringify(slug)} --project-root ${JSON.stringify(root)} --apply`;
    source = requireUploadSource(root);
    const plan = await renamePreflight(source, dbPath, name, slug, io.env);
    assertUploadSource(source, dbPath);
    const already =
      plan.remote.name === name &&
      plan.remote.slug === slug &&
      plan.registryName === name &&
      !plan.uploadPending &&
      localRenamed(plan.local, name, slug, plan.address);
    let message = already
      ? 'Already renamed; nothing changed.'
      : 'Preview: rename the dashboard name and slug, local identity and registry, then upload. Run with --apply while no other session is working in this project.';
    if (flags.apply === 'true' && !already) {
      const patched = await plan.client.renameProject(plan.remote.id, name, slug, source);
      if (!patched.success) {
        if (patched.error?.phase === 'rename-auth')
          throw new Error(`No rename request was sent. ${patched.error.message}`);
        const state = patched.error?.currentState;
        const status = state && typeof state === 'object' ? state.httpStatus : undefined;
        if (typeof status === 'number' && status >= 300 && status < 400)
          throw new Error(`Dashboard rename returned HTTP ${status}. No redirect was followed.`);
        if ([400, 401, 403, 404, 409].includes(status as number))
          throw new Error(
            uploadErrorDetail(source, patched.error, 'The dashboard refused the rename')
          );
        const reread = await plan.client.listOwnedProjects();
        const found = reread.data?.projects.find((project) => project.id === plan.remote.id);
        if (!reread.success || found?.slug !== slug || found.name !== name)
          throw new Error(
            'The dashboard rename outcome is unknown. No local identity or upload state changed.'
          );
      }
      remoteChanged = true;
      const upload = await withUploadLease(
        root,
        true,
        async (claimed) => {
          try {
            await writeRenameLocal(dbPath, plan.local, name, slug, plan.address);
            localChanged = true;
            const registry = await ProjectGraphRegistry.create();
            registry.register({
              project_id: plan.local.metadata.project_id,
              store_path: root,
              name,
            });
            registryChanged = true;
          } catch (error) {
            localError = error;
          }
          // A local failure still reports the real send's result to the lease, never fabricated success.
          return (await attemptDashboardUpload(root, true, undefined, claimed)).outcome;
        },
        { source }
      );
      if (localError) throw localError;
      if (!upload?.success) {
        if (upload?.unrecordedSuccess) throw new Error(upload.error);
        if (upload && uploadPolicyRefusal(root, source))
          throw new Error('The confirming upload failed.');
        throw new Error(
          `The confirming upload did not finish successfully: ${upload?.error ?? 'the upload lease could not be claimed'}.`
        );
      }
      message = 'Renamed the dashboard, local identity and registry; the upload succeeded.';
    }
    result = {
      success: true,
      data: { dryRun: flags.apply !== 'true', message, name, slug, address: plan.address },
      warnings: plan.warnings,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const policy = error instanceof UploadPolicyError;
    const refusal = policy ? error : source && uploadPolicyRefusal(source.projectRoot, source);
    let progress = '';
    if (remoteChanged) {
      progress = localChanged
        ? `The dashboard and local store are renamed. The registry update ${registryChanged ? 'succeeded' : 'did not finish'}.`
        : 'The dashboard is renamed, but the local rename did not finish. No registry rename followed.';
      if (policy) progress += ' The confirming upload was withheld.';
    } else if (policy) progress = 'No rename request was sent.';
    const failure = policy && localError instanceof Error ? ` ${localError.message}` : '';
    result = {
      success: false,
      error: {
        code: 'RENAME_REFUSED',
        message: `${progress} ${detail}${failure}`.trim(),
        suggestion: refusal
          ? `Retry the same reasonbook rename command only if the owner permits uploads. ${refusal.advice}`
          : `Resolve the reported cause, then re-run ${retry}.`,
      },
    };
  }
  io.stdout(`${JSON.stringify(boundErrorFields(result), null, 2)}\n`);
  return result.success ? 0 : 1;
}
