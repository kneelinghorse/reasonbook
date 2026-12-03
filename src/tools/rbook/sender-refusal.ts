// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Turns a SenderResolutionError into the structured refusal a tool call returns.
// ABOUTME: Moved out of src/index.ts in s92-m01 so the suggestion oracle can drive it in-process.

import { resolveRecordPaths } from '../../intelligence/legacy-compat';

import { ADDRESS_REMEDY } from '../../intelligence/project-address';
import { RbookDetector } from '../../intelligence/rbook-detector';
import { findEnclosingStore, isSameDirectory, storeAt } from '../../intelligence/resolution-policy';
import type { ResolutionCandidate, SenderResolutionError } from '../../intelligence/sender-context';
import { RbookErrors } from './errors';
import type { RbookToolError } from './types';

function senderEvidenceMessage(error: SenderResolutionError, evidence: string): string {
  return `${error.message} Resolution evidence: ${evidence}`;
}

// s114-m08 (next step 952): a refused address heal's reason, as sender-context.ts words it around
// project-identity.ts's addressNotStored, and address-rule.ts's verdict for a held address.
const HEAL_REFUSED =
  /^project_identity\.rbook_address is empty or rbook:\/\/unknown\/\*\. The project address (\S+) was not stored: ([\s\S]+?)\. The project keeps an empty address until one that passes is set: rbook_context\(/;
const HELD =
  /^the registered project at ([\s\S]+) already holds it, and two projects with one address make every lookup of it fail$/;

/**
 * The refusal for a store whose address heal was refused, told once with its cause before any path,
 * so the dispatch's 512-character bound keeps why; the remedy names the store as its suggestion.
 */
function refusedAddressHeal(
  error: SenderResolutionError,
  reason: string,
  projectRoot: string
): RbookToolError | null {
  const parts = HEAL_REFUSED.exec(reason);
  if (!parts) return null;
  const [, address, why] = parts;
  const held = HELD.exec(why);
  const cause = held
    ? `Another registered project already holds this project's address, ${address}: the project at ${held[1]}, and two projects with one address make every lookup of it fail.`
    : `This project's address ${address} was not stored: ${why}.`;
  return {
    code: error.code,
    message: `${cause} The call does not fall back to another project.`,
    suggestion: `Set an address that passes with rbook_context(action="update", contextType="project_identity", projectRoot=${JSON.stringify(projectRoot)}, fieldUpdates=[{path: "rbook_address", value: "rbook://<owner>/<project>"}]).`,
  };
}

function isDatabaseFailure(reason: string): boolean {
  return reason === 'failed to open Reasonbook database' || reason.startsWith('DB read error:');
}

async function classifyConcreteSenderCandidate(
  error: SenderResolutionError,
  candidate: ResolutionCandidate,
  mode: 'read' | 'write'
): Promise<RbookToolError> {
  const reason = candidate.rejectReason ?? `${candidate.source} candidate was not acceptable`;
  const projectRoot = candidate.projectRoot;

  if (isDatabaseFailure(reason) && projectRoot) {
    return RbookErrors.dbConnectionFailed(resolveRecordPaths(projectRoot).dbPath, reason);
  }

  if (reason === 'no Reasonbook database at projectRoot' && projectRoot) {
    // validateProject intentionally records one reason for both absence classes. Re-observe the
    // filesystem without the detector cache so the public error does not guess which one occurred.
    try {
      await RbookDetector.getInstance().detect(projectRoot, {
        forceRefresh: true,
      });
      // s92-m01: "a store whose database is gone" is judged by the store marker (`rbook/db/`),
      // never by a bare `rbook/` folder — `src/tools/rbook/` is not a project, and offering to
      // init there would nest a project inside the source tree.
      if (storeAt(projectRoot)) {
        return RbookErrors.dbNotFound(resolveRecordPaths(projectRoot).dbPath, projectRoot);
      }
      // An explicit root inside a project is not a place to init — that would nest a second
      // project inside the first. Name the enclosing project instead.
      const enclosing = candidate.source === 'explicit' ? findEnclosingStore(projectRoot) : null;
      if (enclosing?.hasDatabase && !isSameDirectory(enclosing.root, projectRoot)) {
        return RbookErrors.noProjectForCall({
          situation: 'inside-project',
          dir: projectRoot,
          mode,
          enclosingStore: enclosing.root,
        });
      }
      return RbookErrors.rbookNotDetected(projectRoot);
    } catch (detectionError) {
      const detail =
        detectionError instanceof Error ? detectionError.message : String(detectionError);
      return RbookErrors.senderUnresolvable(
        senderEvidenceMessage(
          error,
          `${reason}; filesystem re-observation failed for '${projectRoot}': ${detail}`
        ),
        error.code
      );
    }
  }

  const heal = projectRoot ? refusedAddressHeal(error, reason, projectRoot) : null;
  if (heal) return heal;

  return RbookErrors.senderUnresolvable(senderEvidenceMessage(error, reason), error.code);
}

/**
 * Classify the resolver's recorded evidence without pre-resolving or repeating identity reads.
 *
 * s92-m01: the resolver now says WHY it refused (`error.outcome`), so the two no-project cases —
 * a working folder that is not a Reasonbook project, and a server with no project context — map straight
 * to their remedy. A refused SELECTED store (explicit root, MCP root, cwd walk-up, or a default) is
 * the last candidate in the trace and keeps the concrete per-reason classification.
 *
 * @param mode - the call's action mode, so a read is told how to read and a write how to write.
 */
export async function classifySenderResolutionError(
  error: SenderResolutionError,
  mode: 'read' | 'write' = 'write'
): Promise<RbookToolError> {
  if (error.code === 'PROJECT_ADDRESS_UNRESOLVABLE') {
    return { code: error.code, message: error.message, suggestion: ADDRESS_REMEDY };
  }
  if (error.outcome === 'no-project-here' && error.workingDir) {
    return RbookErrors.noProjectForCall({
      situation: 'not-a-project',
      dir: error.workingDir,
      mode,
    });
  }
  if (error.outcome === 'contextless-no-default' && error.workingDir) {
    return RbookErrors.noProjectForCall({
      situation: 'contextless',
      dir: error.workingDir,
      mode,
      unappliedDefault: error.unappliedDefault
        ? { name: error.unappliedDefault.name, storePath: error.unappliedDefault.storePath }
        : null,
    });
  }

  const selected = [...error.candidates].reverse().find((candidate) => !candidate.accepted);
  if (selected) return classifyConcreteSenderCandidate(error, selected, mode);

  return RbookErrors.senderUnresolvable(
    senderEvidenceMessage(error, 'the resolver supplied no candidate trace'),
    error.code
  );
}
