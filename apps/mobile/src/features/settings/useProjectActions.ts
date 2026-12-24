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
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { T3_PROJECT_FILE_NAME, type T3ProjectFileScript } from "@t3tools/contracts/t3ProjectFile";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { useGT, useMessages } from "gt-react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useReasonAlert } from "./components/ProblemRow";
import { managedSettingReason, resolveMobileSettingsTargets } from "./settings-scoped-server";
import type { useSelectedProject } from "./useSelectedProject";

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

const NO_MEMBERS: ReadonlyArray<EnvironmentProject> = [];

/** The picked project's actions, each once over its checkouts, and how to change them. */
export function useProjectActions(project: ReturnType<typeof useSelectedProject>) {
  const gt = useGT();
  const m = useMessages();
  const showReason = useReasonAlert();
  const members = project?.members ?? NO_MEMBERS;
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const writable = useEnvironmentsWithScope(project?.targets ?? [], AuthSettingsWriteScope);
  const scoped = resolveMobileSettingsTargets(project?.targets ?? [], members);
  const saving = useAtomValue(store.savingAtom);
  const targets = store.targetsOf(members, serverConfigs);
  const rows = projectActionRows(targets);
  const file = useT3File(project);

  /** Resolves the error to show, or null once saved. */
  const save = async (write: Parameters<typeof store.save>[1]) => {
    const result = await store.save(members, write);
    if (result === null) return gt`Another change is still being saved. Try again.`;
    if (result._tag === "Success") return null;
    return isAtomCommandInterrupted(result)
      ? gt`The connection dropped before this finished.`
      : (errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`);
  };
  const saveNow = async (write: Parameters<typeof save>[0]) => {
    const error = await save(write);
    if (error !== null) showReason(gt`Actions not saved`, error, () => void saveNow(write));
  };
  return {
    rows,
    saving,
    /** Why actions can't be changed here, or null. */
    lock:
      managedSettingReason(scoped, ["defaultProjectScripts"], m) ??
      (targets.length < members.length
        ? gt`Connect every machine with this project to change this.`
        : targets.some((target) => !writable.has(target.environmentId))
          ? gt`Your session on this environment cannot change its settings.`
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
