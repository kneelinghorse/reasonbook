// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Measures deterministic supersession, cited-basis and mission-start answers on a store copy.
// ABOUTME: Returns scratch-only unit scores so callers can pair builds before publishing aggregates.

function unit(id, hits, positives = 1) {
  return { id, score: hits / positives, hits, positives };
}

function chain(source, decisions, hasTime) {
  const seen = new Set([source.id]);
  let row = source;
  let hops = 0;
  let unknownTime = !hasTime(row);
  while (row.superseded_by != null) {
    const next = row.superseded_by;
    if (seen.has(next)) return { cycle: true, unknownTime };
    row = decisions.get(next);
    if (!row) return { unknownTime };
    seen.add(next);
    hops++;
    unknownTime ||= !hasTime(row);
  }
  return { head: row.status === 'superseded' ? undefined : row, hops, unknownTime };
}

async function measureAnswers(source, databaseFile, corpus, labels, measuredAt) {
  const { decisionEvidenceId } = source.moduleAt('tools/rbook/decision-builds-on');
  const { storedTimeMs } = source.moduleAt('tools/rbook/stored-time');
  const clock = typeof measuredAt === 'number' ? measuredAt : storedTimeMs(measuredAt);
  if (!Number.isFinite(clock)) throw new Error('An answer measurement requires a valid clock.');
  const hasTime = (row) => Number.isFinite(storedTimeMs(row.created_at));
  const local = (row) => row.project_id == null || row.project_id === corpus.projectId;
  const localDecisions = new Map(corpus.decisions.filter(local).map((row) => [row.id, row]));
  const localMissions = new Map(corpus.missions.filter(local).map((row) => [row.id, row]));
  const populations = {
    supersession: [],
    supersededShown: [],
    buildsOn: [],
    buildsOnEligible: [],
    mission: [],
  };
  const integrity = {
    supersededWithoutPointer: 0,
    pointersWithoutSupersededStatus: 0,
    missingPointers: 0,
    backwardsLinks: 0,
    pointersToSuperseded: 0,
    cycles: 0,
    maxHops: 0,
    malformedEvidence: 0,
    unresolvedEvidence: 0,
    supersessionUnknownTime: 0,
    buildsOnUnknownTime: 0,
    missionUnknownTime: 0,
    missionIneligiblePositives: 0,
  };

  const originalClock = Date.now;
  try {
    Date.now = () => clock;
    const { value } = await source.captureToolCall('read', async () => {
      const opened = await source.RbookDatabaseClient.create({
        dbPath: databaseFile,
        registerProject: false,
      });
      if (!opened.success || !opened.data)
        throw new Error(
          `Cannot open answer measurement copy (${opened.error?.code ?? 'unknown'}).`
        );
      const client = opened.data;
      try {
        const evidence = client.getMany(
          'SELECT id, evidence FROM strategic_decisions WHERE evidence IS NOT NULL ORDER BY id'
        );
        if (!evidence.success)
          throw new Error(`Cannot read answer evidence (${evidence.error?.code ?? 'unknown'}).`);

        const retriever = new source.HybridRetriever(client);
        const search = async (query, limit) =>
          (
            await retriever.search(query, {
              limit,
              types: ['decision'],
              expandGraph: true,
              citationRecall: true,
            })
          ).map((result) => Number(result.id));

        for (const row of localDecisions.values()) {
          if (row.superseded_by == null) {
            if (row.status === 'superseded') integrity.supersededWithoutPointer++;
            continue;
          }
          if (row.status !== 'superseded') integrity.pointersWithoutSupersededStatus++;
          const successor = localDecisions.get(row.superseded_by);
          if (!successor) integrity.missingPointers++;
          if (successor?.status === 'superseded') integrity.pointersToSuperseded++;
          if (storedTimeMs(successor?.created_at) < storedTimeMs(row.created_at))
            integrity.backwardsLinks++;
          const { head, hops, cycle, unknownTime } = chain(row, localDecisions, hasTime);
          if (cycle) integrity.cycles++;
          integrity.maxHops = Math.max(integrity.maxHops, hops ?? 0);
          if (unknownTime) {
            integrity.supersessionUnknownTime++;
            continue;
          }
          const ids = await search(row.decision_text, 5);
          populations.supersession.push(
            unit(row.id, Number(Boolean(head && ids.includes(head.id))))
          );
          populations.supersededShown.push(unit(row.id, Number(ids.includes(row.id))));
        }

        for (const { id, evidence: raw } of evidence.data) {
          const row = localDecisions.get(id);
          if (!row) continue;
          let entries;
          try {
            entries = JSON.parse(raw);
          } catch {
            // Shipped links also reject unreadable evidence. Keep the omission visible.
          }
          if (!Array.isArray(entries)) {
            integrity.malformedEvidence++;
            continue;
          }
          const occurrences = new Map();
          let top;
          for (const entry of entries) {
            const targetId = decisionEvidenceId(entry);
            if (targetId === undefined || targetId === id) continue;
            const target = localDecisions.get(targetId);
            if (!target) {
              integrity.unresolvedEvidence++;
              continue;
            }
            if (!hasTime(row) || !hasTime(target)) {
              integrity.buildsOnUnknownTime++;
              continue;
            }
            top ??= (await search(row.decision_text, 6))
              .filter((result) => result !== id)
              .slice(0, 5);
            const occurrence = (occurrences.get(targetId) ?? 0) + 1;
            occurrences.set(targetId, occurrence);
            const result = unit(`${id}/${targetId}/${occurrence}`, Number(top.includes(targetId)));
            populations.buildsOn.push(result);
            if (target.status !== 'superseded') populations.buildsOnEligible.push(result);
          }
        }

        for (const query of labels.queries) {
          if (query.kind !== 'mission') continue;
          const row = localMissions.get(query.rowId);
          if (!row) throw new Error('Mission answer label has no matching local record.');
          const targets = query.positiveIds
            .filter((id) => id.startsWith('d:'))
            .map((id) => Number(id.slice(2)));
          if (!targets.length) continue;
          if (!hasTime(row) || targets.some((id) => !hasTime(localDecisions.get(id) ?? {}))) {
            integrity.missionUnknownTime++;
            continue;
          }
          const eligible = targets.filter((id) => localDecisions.get(id).status !== 'superseded');
          integrity.missionIneligiblePositives += targets.length - eligible.length;
          if (!eligible.length) continue;
          const text = source.buildMissionSearchText(row.objective, row.success_criteria);
          const found = await source.findRelevantDecisions(client, text);
          const ids = new Set(found.map((result) => Number(result.id)));
          populations.mission.push(
            unit(row.id, eligible.filter((id) => ids.has(id)).length, eligible.length)
          );
        }
        return { populations, integrity };
      } finally {
        client.close();
      }
    });
    return value;
  } finally {
    Date.now = originalClock;
  }
}

module.exports = { measureAnswers };
