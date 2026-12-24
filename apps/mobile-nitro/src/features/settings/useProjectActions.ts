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
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentProjects } from "../../state/threads.ts";
import { alert } from "../../ui/uikit.ts";
import { settingsTargetsAtom } from "./EnvironmentPicker.tsx";
import { settingsWritersAtom } from "./projectModel.ts";
import { managedSettingReason, resolveMobileSettingsTargets } from "./scopedServerSettings.ts";

const QUIET = { reportFailure: false } as const;

const commands: ProjectActionCommands = {
  updateSettings: (environmentId, patch) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      QUIET,
    ),
  upsertKeybinding: (environmentId, input) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.upsertKeybinding,
      { environmentId, input },
      QUIET,
    ),
  removeKeybinding: (environmentId, input) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.removeKeybinding,
      { environmentId, input },
      QUIET,
    ),
};

/** A project's actions, each once over its checkouts, and how to change them. */
export function useProjectActions(members: ReadonlyArray<EnvironmentProject>) {
  const m = useMessages();
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const writable = useAtomValue(settingsWritersAtom);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const scoped = resolveMobileSettingsTargets(useAtomValue(settingsTargetsAtom), members);
  const targets: ReadonlyArray<ProjectActionTarget> = members.flatMap((member) => {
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
  const file = useT3File(members[0]);

  /** Resolves the error to show, or null once saved or when the save was cut off. */
  const save = async (write: () => Promise<AtomCommandResult<void, unknown>>) => {
    if (savingRef.current) return m(msg("Another change is still being saved. Try again."));
    savingRef.current = true;
    setSaving(true);
    const result = await write();
    savingRef.current = false;
    setSaving(false);
    if (result._tag === "Success") return null;
    return isAtomCommandInterrupted(result)
      ? m(msg("The connection dropped before this finished."))
      : (errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")));
  };
  const saveNow = async (write: Parameters<typeof save>[0]) => {
    const error = await save(write);
    if (error !== null) alert(m(msg("Actions not saved")), error);
  };
  return {
    rows,
    saving,
    /** Why actions can't be changed here, or null. */
    lock:
      managedSettingReason(scoped, ["defaultProjectScripts"], m) ??
      (targets.some((target) => !writable.has(target.environmentId))
        ? m(msg("Your session on this environment cannot change its settings."))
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

const NO_FILE = Atom.make(AsyncResult.initial<never>()).pipe(
  Atom.withLabel("nitro:project-actions:no-file"),
);

/** What the first checkout's `t3.json` declares. */
function useT3File(source: EnvironmentProject | undefined) {
  const result = useAtomValue(
    source === undefined || source.workspaceRoot === ""
      ? NO_FILE
      : projectEnvironment.readFile({
          environmentId: source.environmentId,
          input: {
            cwd: source.workspaceRoot,
            relativePath: T3_PROJECT_FILE_NAME,
            allowMissing: true,
          },
        }),
  );
  const data = AsyncResult.getOrElse(result, () => null);
  const contents = data === null || data.exists === false || data.truncated ? null : data.contents;
  const file = contents === null ? null : parseT3ProjectFile(contents);
  return { scripts: file?.scripts ?? NO_SCRIPTS, invalid: contents !== null && file === null };
}
