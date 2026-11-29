// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Authenticated old dashboard callers receive only readable stream prefixes and honest receipts.
// ABOUTME: Paging cannot advertise more or served marks for a transaction held by its reader protocol.
import { createSuccess } from '../../src/tools/rbook/errors';
import fs from 'fs';
import path from 'path';
import { recordOwnChanges } from '../../src/tools/rbook/record-changes';
import { requestJoin } from '../../src/tools/rbook/record-join';
import { upgradeRecordProtocolForTesting } from '../../src/tools/rbook/record-protocol';
import { changesSince } from '../../src/tools/rbook/record-since';
import { invite, makeFirstCopy, peer, peers, refereeStatus } from '../../src/referee';
import { withReferee } from '../../src/referee/open';
import { dbOf, replicaFixture, type ReplicaFixture } from '../helpers/replica-fixture';
import { ask, callerOf, hostProject } from '../helpers/referee-fixture';
import { onCopy } from '../helpers/shared-copies';

let fixture: ReplicaFixture;
beforeEach(() => {
  fixture = replicaFixture('rbook-referee-protocol-egress-');
});
afterEach(() => fixture.restore());

it('tells a member refused by the reader gate to make a fresh join request', async () => {
  const hosted = await hostProject(fixture.tmp);
  const accountId = 'acct-member';
  const root = path.join(fixture.tmp, 'new-member');
  fs.mkdirSync(path.dirname(dbOf(root)), { recursive: true });
  expect(
    (await ask(hosted.referee, (at) => invite(at, { accountId, name: 'Member', role: 'editor' })))
      .success
  ).toBe(true);
  expect((await ask(hosted.referee, (at) => makeFirstCopy(at, dbOf(root)))).success).toBe(true);
  const request = await onCopy(fixture.tmp, { root, machine: 'member' }, requestJoin, {
    replicaCheck: false,
  });
  expect(request.success).toBe(true);
  const caller = { accountId, replicaId: request.data!.replicaId };
  const refused = await ask(hosted.referee, (at) =>
    peer(at, 'answerJoin', { ...request.data, reads: 1 }, caller)
  );
  expect(refused.error).toMatchObject({
    code: 'RECORD_COPY_TOO_OLD',
    message: expect.stringMatching(/read.*protocol 2/),
    suggestion: expect.stringContaining('reasonbook join --request-out'),
  });
  expect(refused.error?.suggestion).not.toContain('reasonbook move --to owner');
  expect(
    (await ask(hosted.referee, (at) => peer(at, 'answerJoin', request.data, caller))).data
  ).toMatchObject({ replicaId: caller.replicaId });
});

it('retains the reader remedy when a member asks the referee for a successor', async () => {
  const hosted = await hostProject(fixture.tmp);
  const owner = await callerOf(fixture.tmp, hosted.owner, hosted.ownerAccount);
  expect((await ask(hosted.referee, (at) => peer(at, 'hello', { reads: 1 }, owner))).success).toBe(
    true
  );
  const refused = await ask(hosted.referee, (at) =>
    peer(at, 'admitSuccessor', { replicaId: owner.replicaId }, owner)
  );
  expect(refused.error).toMatchObject({
    code: 'RECORD_COPY_TOO_OLD',
    suggestion: expect.stringContaining('sync it and retry the action'),
  });
  expect(refused.error?.suggestion).not.toContain('reasonbook move --to owner');
});

it('legacy requests disclose held protocol2 without claiming served marks and upgrade recovers the stream', async () => {
  const hosted = await hostProject(fixture.tmp);
  const caller = await callerOf(fixture.tmp, hosted.owner, hosted.ownerAccount);
  const changed = await ask(hosted.referee, (at) =>
    withReferee(at, ({ client }) => {
      const back = upgradeRecordProtocolForTesting(2);
      try {
        const saved = client.writeTransaction(() =>
          recordOwnChanges(client, [
            {
              kind: 'member',
              entity: '__member__',
              entityId: 'future-person',
              field: null,
              value: JSON.stringify({ name: 'Future', role: 'editor' }),
            },
          ])
        );
        expect(saved.success).toBe(true);
        return createSuccess(changesSince(client, {}));
      } finally {
        back();
      }
    })
  );
  const full = changed.data!;
  expect(full.some((row) => row.protocol_version === 2)).toBe(true);
  expect((await ask(hosted.referee, (at) => peer(at, 'hello', { reads: 1 }, caller))).success).toBe(
    true
  );
  const before = (await ask(hosted.referee, peers)).data?.find(
    (copy) => copy.replicaId === caller.replicaId
  )?.servedThrough;
  const page = await ask(hosted.referee, (at) =>
    peer(at, 'changesSince', { marks: {}, maxBytes: 1024 * 1024 }, caller)
  );
  expect(page.success).toBe(false);
  expect(page.error?.code).toBe('REFEREE_READS_OLD_PROTOCOL');
  expect(page.error?.message).toMatch(/^Upgrade Reasonbook here/);
  expect(page.error?.suggestion).toMatch(/upgrade|sync/i);
  expect(page.error?.suggestion).not.toMatch(/move --to owner/);
  expect(refereeStatus(page)).toBe(409);
  const copies = await ask(hosted.referee, peers);
  expect(copies.data?.find((copy) => copy.replicaId === caller.replicaId)?.servedThrough).toEqual(
    before
  );
  const raw = await ask(hosted.referee, (at) => peer(at, 'changesSince', {}, caller));
  expect(raw.error).toEqual(page.error);
  await ask(hosted.referee, (at) => peer(at, 'hello', { reads: 2 }, caller));
  expect((await ask(hosted.referee, (at) => peer(at, 'changesSince', {}, caller))).data).toEqual(
    full
  );
});

it('the authenticated move-back refuses old or missing successor reads without publishing authority', async () => {
  const hosted = await hostProject(fixture.tmp);
  const owner = await callerOf(fixture.tmp, hosted.owner, hosted.ownerAccount);
  await ask(hosted.referee, (at) => peer(at, 'hello', { reads: 2 }, owner));
  const admitted = await ask(hosted.referee, (at) =>
    peer(at, 'admitSuccessor', { replicaId: owner.replicaId }, owner)
  );
  expect(admitted.success).toBe(true);
  const replicaId = (admitted.data as { replicaId: string }).replicaId;
  const caller = { ...owner, replicaId };
  const log = () =>
    ask(hosted.referee, (at) =>
      withReferee(at, ({ client }) => createSuccess(changesSince(client, {})))
    );
  for (const reads of [null, 1]) {
    expect((await ask(hosted.referee, (at) => peer(at, 'hello', { reads }, caller))).success).toBe(
      true
    );
    const before = await log();
    const refused = await ask(hosted.referee, (at) => peer(at, 'moveBack', {}, caller));
    expect(refused.success).toBe(false);
    expect(refused.error?.message).toContain(replicaId);
    expect(refused.error?.message).toMatch(/read.*protocol 2/);
    expect(refused.error?.suggestion).toContain('reasonbook move --to owner');
    expect(refused.error?.suggestion).not.toContain('reasonbook join --request-out');
    expect(await log()).toEqual(before);
  }
  await ask(hosted.referee, (at) => peer(at, 'hello', { reads: 2 }, caller));
  expect((await ask(hosted.referee, (at) => peer(at, 'moveBack', {}, caller))).success).toBe(true);
});
