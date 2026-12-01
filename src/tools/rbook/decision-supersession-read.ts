// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Follows the stored decision replacement links without changing the record.
// ABOUTME: Explains incomplete chains and names a moved head with its destination.

import { isAbsolute } from 'node:path';
import { callText } from './answer-page';
import type { SpinOutPointer, SpinOutRead } from './spin-out-read';
import type { RbookToolResult } from './types';

type UnresolvedState =
  | 'no-replacement'
  | 'cycle'
  | 'missing'
  | 'read-failed'
  | 'invalid-pointer'
  | 'invalid-destination';

export type DecisionSupersession<Head> = { readonly chain: readonly number[] } & (
  | { readonly state: 'resolved'; readonly head: Head }
  | { readonly state: 'spun-out'; readonly destination: SpinOutPointer }
  | { readonly state: UnresolvedState }
);

interface DecisionChainRow {
  readonly id: number;
  readonly status: string | null;
  readonly superseded_by: number | null;
}

export function readDecisionSupersession<Row extends DecisionChainRow, Head>(
  first: Row,
  read: (id: number) => RbookToolResult<Row | undefined>,
  describe: (row: Row) => Head,
  spinOut: SpinOutRead,
  localProjectId: string
): DecisionSupersession<Head> {
  const chain = [first.id];
  const seen = new Set(chain);
  let current = first;

  for (;;) {
    // Spin-out archives the source row. Check its outgoing marker before treating it as local.
    const destination = spinOut.pointer('decision', current.id);
    if (destination) {
      if (
        destination.sourceProjectId !== localProjectId ||
        destination.targetProjectId === localProjectId ||
        !isAbsolute(destination.targetRoot)
      ) {
        return { state: 'invalid-destination', chain };
      }
      return { state: 'spun-out', chain, destination };
    }
    if (current.status !== 'superseded')
      return { state: 'resolved', chain, head: describe(current) };

    const nextId = current.superseded_by;
    if (nextId === null) return { state: 'no-replacement', chain };
    if (!Number.isSafeInteger(nextId) || nextId < 1) return { state: 'invalid-pointer', chain };
    chain.push(nextId);
    if (seen.has(nextId)) return { state: 'cycle', chain };
    seen.add(nextId);

    // The replacement references a decision id in this store. A correction may link rows of
    // different origins. The row's project_id governs how its text is framed when shown.
    const next = read(nextId);
    if (!next.success) return { state: 'read-failed', chain };
    if (!next.data) return { state: 'missing', chain };
    current = next.data;
  }
}

export function formatDecisionSupersession<Head>(
  supersession: DecisionSupersession<Head>,
  formatHead: (head: Head) => string[]
): string[] {
  const { chain, state } = supersession;
  const last = chain[chain.length - 1];
  const lines = [`Supersession chain: ${chain.map((id) => `#${id}`).join(' → ')}`];
  if (state === 'resolved') return [...lines, ...formatHead(supersession.head), ''];
  if (state === 'spun-out') {
    const destination = supersession.destination;
    const call = callText('rbook_decisions', {
      action: 'show',
      decisionId: destination.targetId,
      projectRoot: destination.targetRoot,
    });
    return [
      ...lines,
      `Supersession head #${last} was spun out as decision #${destination.targetId}.`,
      `Read the destination with ${call}.`,
      '',
    ];
  }
  const reason: Record<UnresolvedState, string> = {
    'no-replacement': `Decision #${last} has no recorded replacement.`,
    cycle: `A cycle repeats decision #${last}.`,
    missing: `Decision #${last} is missing from this store.`,
    'read-failed': `Decision #${last} could not be read.`,
    'invalid-pointer': `Decision #${last} has an invalid replacement pointer.`,
    'invalid-destination': `Decision #${last} has an invalid spin-out destination.`,
  };
  return [...lines, reason[state], ''];
}
