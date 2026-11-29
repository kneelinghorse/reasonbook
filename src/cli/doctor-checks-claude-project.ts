// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Diagnoses a Claude plugin switched off at a supported Reasonbook record root.
// ABOUTME: Keeps project exceptions scoped to their deciding files and manual-server alternatives.

import type { CheckContext, DoctorInputs } from './doctor-checks';
import type { PluginRecord } from './doctor-read';
import type { ProjectState } from './doctor-read-records';

type ApprovesProjectServer = (inputs: DoctorInputs, root: string, name: string) => boolean;

const decidingFile = (project: ProjectState, name: string) =>
  project.claudeScope?.checked
    ? project.claudeScope.pluginSettings.find(({ values }) => typeof values[name] === 'boolean')
    : undefined;

export function describeUserPluginOverrides(
  projects: readonly ProjectState[],
  disabled: readonly PluginRecord[]
): string {
  const names = [
    ...new Set(disabled.filter(({ scope }) => scope === 'user').map(({ name }) => name)),
  ];
  const enabled: string[] = [];
  const unverified: string[] = [];
  for (const project of projects) {
    if (!project.claudeScope) continue;
    if (!project.claudeScope.checked || project.unread.length) unverified.push(project.root);
    else if (names.some((name) => decidingFile(project, name)?.values[name] === true))
      enabled.push(project.root);
  }
  return [
    enabled.length ? ` Project or local settings enable it in ${enabled.join(', ')}.` : '',
    unverified.length ? ` Doctor did not check plugin enablement in ${unverified.join(', ')}.` : '',
  ].join('');
}

function hasManualServer(
  inputs: DoctorInputs,
  project: ProjectState,
  approves: ApprovesProjectServer
): boolean {
  const { claude } = inputs;
  const { root, claudeScope } = project;
  if (!claudeScope?.checked) return false;
  const disabled = new Set(claude.switches[root]?.disabled);
  const localNames = new Set(claude.localServerNames[root]);
  const projectNames = new Set(
    claudeScope.serverNames.filter(
      (name) => !disabled.has(name) && !localNames.has(name) && approves(inputs, root, name)
    )
  );
  // Choose the effective entry by name before deciding whether it runs Reasonbook.
  return (
    (claude.localServers.ok &&
      (claude.localServers.value[root] ?? []).some(({ name }) => localNames.has(name))) ||
    claudeScope.servers.some(({ name }) => projectNames.has(name)) ||
    (claude.userServers.ok &&
      claude.userServers.value.some(
        ({ name }) => !disabled.has(name) && !localNames.has(name) && !projectNames.has(name)
      ))
  );
}

export function claudeProjectPluginChecks(
  inputs: DoctorInputs,
  ctx: CheckContext,
  records: readonly PluginRecord[],
  editions: readonly string[],
  approves: ApprovesProjectServer
): void {
  if (!records.some(({ scope }) => scope === 'user')) return;
  for (const project of inputs.projects) {
    const { root, claudeScope } = project;
    if (!claudeScope) continue;
    if (!claudeScope.checked) {
      const location = claudeScope.localSettingsRoot;
      ctx.add({
        id: 'claude-plugin-scope-not-checked',
        projectRoot: root,
        severity: 'note',
        summary: location
          ? `Doctor did not check Claude Code plugin enablement in ${root}. Claude Code reads local settings in ${location}.`
          : `Doctor did not check Claude Code plugin enablement in ${root}. The local settings location could not be verified from its .git file.`,
        evidence: [],
        fix: null,
        order: 2,
      });
      continue;
    }
    if (project.unread.length) continue;
    const applies = records.filter(
      (record) => record.scope === 'user' || record.projectPath === root
    );
    const choices = editions.flatMap((name) => {
      const copies = applies.filter((record) => record.name === name);
      if (!copies.length) return [];
      const file = decidingFile(project, name);
      return [
        {
          name,
          file,
          enabled: file?.values[name] ?? copies.some((record) => record.enabled !== false),
          scopes: [...new Set(copies.map(({ scope }) => scope ?? 'unknown'))],
        },
      ];
    });
    if (choices.some(({ enabled }) => enabled) || !choices.some(({ file }) => file)) continue;
    if (hasManualServer(inputs, project, approves)) continue;
    if (claudeScope.unread.length) {
      ctx.unchecked(
        'claude-project-servers',
        `Doctor could not check whether a manual Reasonbook server runs in ${root}.`,
        claudeScope.unread.join(', ')
      );
      continue;
    }

    const commands = choices.map(({ name }) => `claude plugin enable ${name} --scope local`);
    ctx.add({
      id: 'claude-plugin-off-in-project',
      projectRoot: root,
      severity: 'fix',
      summary: `Claude Code turns ${choices.map(({ name }) => name).join(' and ')} off in ${root}.`,
      evidence: choices.flatMap(({ name, file, scopes }) => [
        ...(file ? [`enabledPlugins[${JSON.stringify(name)}] is false in ${file.file}`] : []),
        ...scopes.map((scope) => `${name}, ${scope} scope`),
      ]),
      fix:
        commands.length === 2
          ? `enable one edition: ${commands[0]} (run in ${root}), or ${commands[1]} (run in ${root}) for the chat edition, not both`
          : `${commands[0]} (run in ${root})`,
      order: 2,
    });
  }
}
