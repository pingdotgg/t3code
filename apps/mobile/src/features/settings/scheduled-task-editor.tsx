import { msg, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useMemo, useCallback, type Dispatch, type SetStateAction } from "react";

import { useProjects, useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { threadFamilies } from "../../state/threads";
import { createDraft } from "./scheduledTaskDraft";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { settingsTargetsForProject } from "./settings-environment-filter.logic";

import {
  scheduledTaskEditorHasChanges,
  scheduledTaskEditorSessionAtom,
  setScheduledTaskEditorSaving,
  startScheduledTaskEditor,
  updateScheduledTaskEditor,
  readScheduledTaskEditor,
  type ScheduledTaskEditor,
} from "./scheduled-task-editor-state";

export function useScheduledTaskThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
) {
  const ref =
    environmentId === null || threadId === null ? null : scopeThreadRef(environmentId, threadId);
  const shell = useQuietThreadShell(ref);
  // The shell can omit older settled threads; their family read still carries the row.
  const family = useEnvironmentQuery(
    ref !== null && shell === null
      ? threadFamilies.familyAtom(ref.environmentId, ref.threadId)
      : null,
  );
  return shell ?? family.data?.threads.find((row) => row.id === threadId) ?? null;
}

export function useScheduledTaskDestinationLabel(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): string {
  const m = useMessages();
  const thread = useScheduledTaskThread(environmentId, threadId);
  if (environmentId === null || threadId === null) return m(msg("Started by the first run"));
  return thread?.title.trim() || m(msg`Thread ${{ id: threadId }}`);
}

/** The form draft lives in an atom, so it survives while its native picker routes are on top. */
export function useScheduledTaskEditor() {
  const { selectedTargets, selectedProjectKey, projectGroups } = useSettingsEnvironmentFilter();
  const selectedGroup = projectGroups.find((group) => group.key === selectedProjectKey);
  const configs = useServerConfigs();
  const projects = useProjects();
  const defaultTarget = settingsTargetsForProject(
    selectedTargets,
    selectedProjectKey === null ? null : selectedGroup,
  )[0];
  const draftForEnvironment = useCallback(
    (environmentId: EnvironmentId) => {
      const environmentProjects = projects.filter(
        (project) => project.environmentId === environmentId,
      );
      const project =
        environmentProjects.find((project) =>
          selectedGroup?.members.some(
            (member) =>
              member.project.environmentId === environmentId && member.project.id === project.id,
          ),
        ) ??
        environmentProjects.find(
          (project) => project.pinnedAt != null && project.archivedAt == null,
        ) ??
        environmentProjects.find((project) => project.archivedAt == null);
      return createDraft(
        project?.id ?? null,
        scheduledTaskDefaultModel(configs.get(environmentId) ?? null, project ?? null),
      );
    },
    [configs, projects, selectedGroup],
  );
  // Direct links can open the new-task form before environments have connected.
  const defaultEditor = useMemo(
    () =>
      defaultTarget
        ? {
            environmentId: defaultTarget.environmentId,
            environmentLabel: defaultTarget.displayLabel,
            draft: draftForEnvironment(defaultTarget.environmentId),
          }
        : null,
    [defaultTarget, draftForEnvironment],
  );
  const session = useAtomValue(scheduledTaskEditorSessionAtom);
  const voiceOwnerKey = `scheduled-task:${session?.id ?? 0}`;
  const editor = session ? session.current : defaultEditor;
  const initial = session ? session.initial : defaultEditor;
  const hasChanges = scheduledTaskEditorHasChanges(initial, editor);
  const saving = session?.saving ?? false;
  const setSaving = (next: boolean) => setScheduledTaskEditorSaving(next, defaultEditor);
  const setEditor: Dispatch<SetStateAction<ScheduledTaskEditor | null>> = (update) => {
    updateScheduledTaskEditor(update, defaultEditor);
  };
  const startEditor = startScheduledTaskEditor;
  const resetEditor = () => startEditor(defaultEditor);
  const readEditor = () => readScheduledTaskEditor(voiceOwnerKey, defaultEditor);
  return {
    editor,
    voiceOwnerKey,
    readEditor,
    setEditor,
    startEditor,
    hasChanges,
    saving,
    setSaving,
    resetEditor,
    draftForEnvironment,
  };
}
