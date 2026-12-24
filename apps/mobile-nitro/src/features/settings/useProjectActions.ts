import { useAtomValue } from "@effect/atom-react";
import {
  createProjectActionStore,
  findProjectActionRow,
  importProjectAction,
  missingProjectActions,
  type ProjectActionInput,
  type ProjectActionRow,
  projectActionRows,
  projectActionRowTargets,
  submitProjectAction,
  writeProjectActions,
} from "@t3tools/client-runtime/project-actions";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { T3_PROJECT_FILE_NAME, type T3ProjectFileScript } from "@t3tools/contracts/t3ProjectFile";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentProjects } from "../../state/threads.ts";
import { settingsTargetsAtom } from "./EnvironmentPicker.tsx";
import { showReason } from "./ProblemRow.tsx";
import { settingsWritersAtom } from "./projectModel.ts";
import { managedSettingReason, resolveMobileSettingsTargets } from "./scopedServerSettings.ts";

const QUIET = { reportFailure: false } as const;

const store = createProjectActionStore({
  registry: appAtomRegistry,
  serverConfigsAtom: environmentServerConfigsAtom,
  projectsAtom: environmentProjects.projectsAtom,
  commands: {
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
  },
});

/** A project's actions, each once over its checkouts, and how to change them. */
export function useProjectActions(members: ReadonlyArray<EnvironmentProject>) {
  const m = useMessages();
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const writable = useAtomValue(settingsWritersAtom);
  const scoped = resolveMobileSettingsTargets(useAtomValue(settingsTargetsAtom), members);
  const saving = useAtomValue(store.savingAtom);
  const targets = store.targetsOf(members, serverConfigs);
  const rows = projectActionRows(targets);
  const file = useT3File(members[0]);

  /** Resolves the error to show, or null once saved. */
  const save = async (write: Parameters<typeof store.save>[1]) => {
    const result = await store.save(members, write);
    if (result === null) return m(msg("Another change is still being saved. Try again."));
    if (result._tag === "Success") return null;
    return isAtomCommandInterrupted(result)
      ? m(msg("The connection dropped before this finished."))
      : (errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")));
  };
  const saveNow = async (write: Parameters<typeof save>[0]) => {
    const error = await save(write);
    if (error !== null)
      void showReason(m(msg("Actions not saved")), error, () => void saveNow(write));
  };
  return {
    rows,
    saving,
    /** Why actions can't be changed here, or null. */
    lock:
      managedSettingReason(scoped, ["defaultProjectScripts"], m) ??
      (targets.length < members.length
        ? m(msg("Connect every machine with this project to change this."))
        : targets.some((target) => !writable.has(target.environmentId))
          ? m(msg("Your session on this environment cannot change its settings."))
          : null),
    overridden: scoped.some((target) => target.sources.defaultProjectScripts === "project"),
    invalidFile: file.invalid,
    importable: missingProjectActions(file.scripts, targets),
    /** The action a row opened, also once a partial save split its row. */
    find: (rowKey: string) => findProjectActionRow(targets, rowKey),
    submit: (
      row: ProjectActionRow | null,
      action: ProjectActionInput,
      created?: { readonly id: string | null; readonly onCreated: (id: string) => void },
    ) =>
      save((context) =>
        submitProjectAction({
          ...context,
          targets:
            row === null
              ? context.targets
              : (findProjectActionRow(context.targets, row.key)?.targets ??
                projectActionRowTargets(context.targets, row)),
          scriptId: row?.script.id ?? created?.id ?? null,
          action,
          onActionCreated: created?.onCreated,
          retryingCreation: row === null && created?.id != null,
        }),
      ),
    // Every checkout the row named, so a retry also removes a shortcut left over by the last try.
    remove: (row: ProjectActionRow) =>
      save((context) =>
        writeProjectActions({
          ...context,
          targets: projectActionRowTargets(context.targets, row),
          transform: (current) => current.filter((script) => script.id !== row.script.id),
          scriptId: row.script.id,
          keybinding: null,
        }),
      ),
    importAction: (script: T3ProjectFileScript) =>
      void saveNow((context) => importProjectAction({ ...context, file: script })),
    restoreDefaults: () => {
      const removedIds = rows.map((row) => row.script.id);
      void saveNow((context) =>
        writeProjectActions({ ...context, transform: () => null, removedIds }),
      );
    },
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
