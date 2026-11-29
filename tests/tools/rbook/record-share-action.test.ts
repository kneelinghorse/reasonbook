// SPDX-License-Identifier: Apache-2.0
// ABOUTME: s96-m13 (design §s96-m13 items 1, 6) — sharing names its owner by an author name and refuses a store git tracks;
// ABOUTME: a shared copy refuses a restore; reasonbook copy makes a store that joins, and never overwrites one.
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { runCli } from '../../../src/cli';
import type { CliIo } from '../../../src/cli/core';
import { LEGACY } from '../../../src/intelligence/legacy-compat';
import { readUserAuthor, writeUserAuthor } from '../../../src/intelligence/user-author';
import { RbookDatabaseClient } from '../../../src/tools/rbook/client';
import { rbookDbRestore } from '../../../src/tools/rbook/rbook-db-restore';
import { answerJoin, applyJoin, requestJoin } from '../../../src/tools/rbook/record-join';
import { inviteMember } from '../../../src/tools/rbook/record-membership';
import { shareRecord } from '../../../src/tools/rbook/record-share';
import { shareProject } from '../../../src/tools/rbook/record-share-action';
import { establishReplica } from '../../../src/tools/rbook/replica-identity';
import {
  dbOf,
  project,
  replicaFixture,
  useMachine,
  type ReplicaFixture,
} from '../../helpers/replica-fixture';
import { onCopy, ownerCopy, read } from '../../helpers/shared-copies';

let fixture: ReplicaFixture;
beforeEach(() => {
  fixture = replicaFixture('rbook-share-');
});
afterEach(() => fixture.restore());

const share = (root: string, machine: string, options: { authorName?: string } = {}) =>
  onCopy(fixture.tmp, { root, machine }, (client) => shareProject(client, root, options), {
    replicaCheck: false,
  });

async function cli(argv: string[]) {
  let stdout = '';
  const stderr: string[] = [];
  const io: CliIo = {
    env: process.env,
    cwd: fixture.tmp,
    readStdin: async () => '',
    stdout: (text) => {
      stdout += text;
    },
    stderr: (line) => {
      stderr.push(line);
    },
  };
  return { code: await runCli(argv, io), stdout, stderr };
}

describe('share', () => {
  it.each(['init-only', 'legacy'])(
    'direct share seeds the missing identity in the %s layout',
    async (layout) => {
      useMachine(fixture.tmp, 'owner');
      const root = path.join(fixture.tmp, 'fresh-project');
      fs.mkdirSync(root);
      expect(
        (await cli(['init', '--level', 'builder', '--no-hooks', '--project-root', root])).code
      ).toBe(0);
      let dbPath = dbOf(root);
      if (layout === 'legacy') {
        const legacy = path.join(root, LEGACY.recordDirectory);
        fs.renameSync(path.join(root, 'rbook'), legacy);
        dbPath = path.join(legacy, 'db', LEGACY.databaseFile);
        fs.renameSync(path.join(legacy, 'db', 'rbook.sqlite'), dbPath);
      }

      const opened = await RbookDatabaseClient.create({ dbPath, replicaCheck: false });
      expect(opened.success).toBe(true);
      const client = opened.data!;
      try {
        const before = client.getOne("SELECT content FROM contexts WHERE id = 'project_identity'");
        expect(before.success).toBe(true);
        expect(before.data).toBeUndefined();
        const outcome = shareProject(client, root, { authorName: 'Owner' });
        expect(outcome).toMatchObject({ success: true, data: { block: 0, owner: 'Owner' } });
        const identity = client.getOne<{ content: string }>(
          "SELECT content FROM contexts WHERE id = 'project_identity'"
        );
        const content = JSON.parse(identity.data!.content) as { project_id: string };
        expect(content).toMatchObject({
          project_name: 'fresh-project',
          project_id: client.getOne<{ value: string }>(
            "SELECT value FROM metadata WHERE key = 'project_id'"
          ).data!.value,
        });
        expect(
          client.getOne("SELECT entity_id FROM record_changes WHERE kind = 'baseline'").data
        ).toMatchObject({ entity_id: content.project_id });
      } finally {
        client.close();
      }
      if (layout === 'legacy') expect(fs.existsSync(dbOf(root))).toBe(false);
    },
    120000
  );

  it('reports the missing identity and a project-facing action when the share guard refuses', async () => {
    const root = project(fixture.tmp, 'unready-project');
    await onCopy(fixture.tmp, { root, machine: 'owner' }, (client) => {
      expect(client.execute("DELETE FROM contexts WHERE id = 'project_identity'").success).toBe(
        true
      );
      expect(() => shareRecord(client)).toThrow(/project identity row.*try sharing again/i);
    });
  });

  it('reports the schema condition and a project-facing action when the replica guard refuses', async () => {
    const root = project(fixture.tmp, 'unready-replica');
    await onCopy(fixture.tmp, { root, machine: 'owner' }, (client) => {
      expect(() => establishReplica(client, { block: 0 })).toThrow(
        /firehose columns.*before this copy takes an identity/i
      );
    });
  });

  it("makes the owner's copy the first authority in block 0, named by its author name, once", async () => {
    useMachine(fixture.tmp, 'air');
    writeUserAuthor('Derek');
    const root = project(fixture.tmp, 'p');
    const readIdentity = () =>
      read(
        { root },
        "SELECT content, source_path, updated_at FROM contexts WHERE id = 'project_identity'"
      );
    const identity = readIdentity();
    expect(identity).toHaveLength(1);
    const shared = await share(root, 'air');
    expect(shared.data).toMatchObject({ block: 0, owner: 'Derek' });
    expect(readIdentity()).toEqual(identity);
    expect(
      read(
        { root },
        "SELECT json_extract(value, '$.owner') AS owner FROM record_changes WHERE kind = 'baseline'"
      )
    ).toEqual([{ owner: 'Derek' }]);
    expect((await share(root, 'air')).error?.message).toMatch(/shared already/);
  }, 120000);

  it('asks for an author name when none is set, and authorName sets it: no dashboard account needed', async () => {
    useMachine(fixture.tmp, 'air');
    const root = project(fixture.tmp, 'p');
    expect((await share(root, 'air')).error).toMatchObject({
      message: expect.stringMatching(/none is set here/),
      suggestion: expect.stringMatching(/authorName|reasonbook config author/),
    });
    expect((await share(root, 'air', { authorName: 'Derek' })).data).toMatchObject({
      owner: 'Derek',
    });
    expect(readUserAuthor()).toBe('Derek');
  }, 120000);

  it('a project whose git repository tracks its store cannot be shared', async () => {
    useMachine(fixture.tmp, 'air');
    writeUserAuthor('Derek');
    const root = project(fixture.tmp, 'p');
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, 'add', '-f', path.join('rbook', 'db', 'rbook.sqlite')]);
    expect((await share(root, 'air')).error).toMatchObject({
      code: 'RECORD_WRITE_REFUSED',
      message: expect.stringMatching(/tracks its store \(rbook\/db\/rbook\.sqlite\)/),
      suggestion: expect.stringMatching(/git rm --cached/),
    });
    expect(read({ root }, "SELECT count(*) AS n FROM metadata WHERE key = 'replica_id'")).toEqual([
      { n: 0 },
    ]);
  }, 120000);
});

describe('restore and copy on a shared record', () => {
  it('a copy of a shared record refuses a restore, which would lose what it has not synced', async () => {
    const owner = await ownerCopy(fixture.tmp);
    useMachine(fixture.tmp, owner.machine);
    const refused = await rbookDbRestore({
      projectRoot: owner.root,
      snapshotId: 'any',
      confirm: true,
    });
    expect(refused.error).toMatchObject({
      code: 'RECORD_WRITE_REFUSED',
      message: expect.stringMatching(/copy of a shared record/),
    });
  }, 120000);

  it('reasonbook copy makes a store that joins, and never writes over one already there', async () => {
    const owner = await ownerCopy(fixture.tmp);
    await onCopy(fixture.tmp, owner, (client) => inviteMember(client, { name: 'Darryl' }));
    useMachine(fixture.tmp, owner.machine);
    const dest = path.join(fixture.tmp, 'carried');
    const made = await cli(['copy', '--to', dest, '--project-root', owner.root]);
    expect(made).toMatchObject({ code: 0, stderr: [] });
    expect(fs.existsSync(dbOf(dest))).toBe(true);
    expect(
      (await cli(['copy', '--to', dest, '--project-root', owner.root])).stderr.join(' ')
    ).toMatch(/already holds a store/);
    const zip = { root: dest, machine: 'machine-studio' };
    useMachine(fixture.tmp, zip.machine);
    writeUserAuthor('Darryl');
    const request = await onCopy(fixture.tmp, zip, (client) => requestJoin(client), {
      replicaCheck: false,
    });
    const answer = await onCopy(fixture.tmp, owner, (client) =>
      answerJoin(client, request.data!, 'Darryl')
    );
    const applied = await onCopy(fixture.tmp, zip, (client) => applyJoin(client, answer.data!), {
      replicaCheck: false,
    });
    expect(applied.data).toMatchObject({ block: 1, member: 'Darryl' });
  }, 120000);
});
