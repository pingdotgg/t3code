import {
  importableProjectActions,
  type ProjectActionCommands,
  type ProjectActionInput,
  type ProjectActionRow,
  projectActionRows,
  type ProjectActionTarget,
  submitProjectAction,
  writeProjectActions,
} from "@t3tools/client-runtime/project-actions";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { useProjects, useServerConfigs } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { managedSettingReason, resolveMobileSettingsTargets } from "./settings-scoped-server";
import type { useSelectedProject } from "./useSelectedProject";

/** The picked project's actions, each once over its checkouts, and how to change them. */
export function useProjectActions(project: ReturnType<typeof useSelectedProject>) {
  const gt = useGT();
  const m = useMessages();
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const writable = useEnvironmentsWithScope(project?.targets ?? [], AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const upsertKeybinding = useAtomCommand(serverEnvironment.upsertKeybinding, {
    reportFailure: false,
  });
  const removeKeybinding = useAtomCommand(serverEnvironment.removeKeybinding, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const commands: ProjectActionCommands = {
    updateSettings: (environmentId, patch) => updateSettings({ environmentId, input: { patch } }),
    upsertKeybinding: (environmentId, input) => upsertKeybinding({ environmentId, input }),
    removeKeybinding: (environmentId, input) => removeKeybinding({ environmentId, input }),
  };
  const scoped = resolveMobileSettingsTargets(project?.targets ?? [], project?.members ?? []);
  const targets: ReadonlyArray<ProjectActionTarget> = (project?.members ?? []).flatMap((member) => {
    const config = serverConfigs.get(member.environmentId);
    return config
      ? [
          {
            environmentId: member.environmentId,
            settings: config.settings,
            keybindings: config.keybindings,
            project: member,
          },
        ]
      : [];
  });
  const rows = projectActionRows(targets);
  const file = useT3File(project);

  /** Resolves the error to show, or null once saved or when the save was cut off. */
  const save = async (write: () => Promise<AtomCommandResult<void, unknown>>) => {
    if (savingRef.current) return gt`Another change is still being saved. Try again.`;
    savingRef.current = true;
    setSaving(true);
    const result = await write();
    savingRef.current = false;
    setSaving(false);
    if (result._tag === "Success") return null;
    return isAtomCommandInterrupted(result)
      ? gt`The connection dropped before this finished.`
      : (errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`);
  };
  const saveNow = async (write: Parameters<typeof save>[0]) => {
    const error = await save(write);
    if (error !== null) Dialog.alert(gt`Actions not saved`, error);
  };
  return {
    rows,
    saving,
    /** Why actions can't be changed here, or null. */
    lock:
      managedSettingReason(scoped, ["defaultProjectScripts"], m) ??
      (targets.some((target) => !writable.has(target.environmentId))
        ? gt`Your session on this environment cannot change its settings.`
        : null),
    overridden: scoped.some((target) => target.sources.defaultProjectScripts === "project"),
    invalidFile: file.invalid,
    importable: importableProjectActions(
      file.scripts,
      rows.map((row) => row.script),
    ),
    submit: (
      row: ProjectActionRow | null,
      action: ProjectActionInput,
      created?: { readonly id: string | null; readonly onCreated: (id: string) => void },
    ) =>
      save(() =>
        submitProjectAction({
          targets: row?.targets ?? targets,
          projects,
          commands,
          scriptId: row?.script.id ?? created?.id ?? null,
          action,
          onActionCreated: created?.onCreated,
          retryingCreation: row === null && created?.id != null,
        }),
      ),
    remove: (row: ProjectActionRow) =>
      save(() =>
        writeProjectActions({
          targets: row.targets,
          projects,
          commands,
          transform: (current) => current.filter((script) => script.id !== row.script.id),
          scriptId: row.script.id,
          keybinding: null,
        }),
      ),
    importAction: (action: ProjectActionInput) =>
      void saveNow(() =>
        submitProjectAction({ targets, projects, commands, scriptId: null, action }),
      ),
    restoreDefaults: () =>
      void saveNow(() =>
        writeProjectActions({ targets, projects, commands, transform: () => null }),
      ),
  };
}

const NO_SCRIPTS: NonNullable<NonNullable<ReturnType<typeof parseT3ProjectFile>>["scripts"]> = [];

/** What the first checkout's `t3.json` declares. */
function useT3File(project: ReturnType<typeof useSelectedProject>) {
  const source = project?.representative;
  const query = useEnvironmentQuery(
    source === undefined || source.workspaceRoot === ""
      ? null
      : projectEnvironment.readFile({
          environmentId: source.environmentId,
          input: {
            cwd: source.workspaceRoot,
            relativePath: T3_PROJECT_FILE_NAME,
            allowMissing: true,
          },
        }),
  );
  const contents =
    query.data === null || query.data.exists === false || query.data.truncated
      ? null
      : query.data.contents;
  const file = contents === null ? null : parseT3ProjectFile(contents);
  return { scripts: file?.scripts ?? NO_SCRIPTS, invalid: contents !== null && file === null };
}
