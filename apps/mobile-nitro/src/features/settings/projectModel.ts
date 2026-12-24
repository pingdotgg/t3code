import { useAtomValue } from "@effect/atom-react";
import { projectModelState } from "@t3tools/client-runtime/project-model-settings";
import { skipTargetsWithoutModel } from "@t3tools/client-runtime/settings-models";
import {
  planScopedSettingsClear,
  planScopedSettingsPatch,
  resolveScopedSettingsTargets,
  settingAvailability,
  settingsFilterScope,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Atom from "effect/reactivity/Atom";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { environmentSession, sessionHasScope } from "../../state/server.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { alert } from "../../ui/uikit.ts";
import { buildModelOptions, findModelOption } from "../modelPicker/modelOptions.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import { settingsTargetsAtom } from "./EnvironmentPicker.tsx";
import { saveSettings, useWithPendingSettings } from "./settingsWriter.ts";
import { canWriteSettingsNow } from "./useScopedSettingsTargets.ts";

const SHEET_CLOSE_MS = 600;

/** Connected environments whose settings this session may change. */
export const settingsWritersAtom = Atom.make(
  (get) =>
    new Set(
      get(settingsTargetsAtom).flatMap(({ environmentId }) =>
        sessionHasScope(
          get(environmentSession.sessionStateAtom(environmentId)),
          AuthSettingsWriteScope,
        )
          ? [environmentId]
          : [],
      ),
    ),
).pipe(Atom.withLabel("nitro:settings-writers"));

/** A project's checkouts with the models each can run now. */
function readModelTargets(
  environments: Atom.Type<typeof settingsTargetsAtom>,
  members: ReadonlyArray<EnvironmentProject>,
  configs: Atom.Type<typeof environmentServerConfigsAtom>,
) {
  const scope = settingsFilterScope(environments, members);
  const targets = resolveScopedSettingsTargets(scope, environments);
  const models = targets.map((target) => {
    const config = configs.get(target.environment.environmentId) ?? null;
    const find = (selection: ModelSelection) =>
      findModelOption(config, buildModelOptions(config, selection, target.projectId), selection);
    return {
      environmentId: target.environmentId,
      projectId: target.projectId,
      label: target.label,
      settings: target.settings,
      source: target.sources.defaultModelSelection === "project" ? "project" : "environment",
      modelLabel: (selection: ModelSelection) => find(selection)?.label ?? null,
      canRun: (selection: ModelSelection) => find(selection) !== null,
    } as const;
  });
  return { models, scope, targets };
}

/** The model new threads of a project start with, and how to change or reset it. */
export function useProjectModel(members: ReadonlyArray<EnvironmentProject>) {
  const m = useMessages();
  const environments = useAtomValue(settingsTargetsAtom);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const writers = useAtomValue(settingsWritersAtom);
  const { models, scope, targets } = readModelTargets(
    useWithPendingSettings(environments),
    members,
    configs,
  );
  const state = projectModelState(models, m);
  const save = (selection: ModelSelection) => {
    // The picker keeps this callback while it is open, so read what is there now.
    const environments = appAtomRegistry.get(settingsTargetsAtom);
    const { models, scope } = readModelTargets(
      environments,
      members,
      appAtomRegistry.get(environmentServerConfigsAtom),
    );
    const { refuses, note } = skipTargetsWithoutModel(
      models,
      (target) => target.canRun(selection),
      mNow,
    );
    void saveSettings(environments, (current) =>
      planScopedSettingsPatch(
        scope,
        current,
        { defaultModelSelection: selection },
        { canWrite: canWriteSettingsNow, refuses },
        mNow,
      ),
    );
    // An alert opened over the model sheet would leave with it.
    if (note !== null) setTimeout(() => alert(note, ""), SHEET_CLOSE_MS);
  };
  const { disabled, note: lock } = settingAvailability(
    targets,
    ["defaultModelSelection"],
    (id) => writers.has(id),
    m,
  );
  const [first] = targets;
  return {
    ...state,
    /** Why the model can't be changed here, or null. */
    lock: disabled ? (lock ?? null) : null,
    available:
      first !== undefined &&
      buildModelOptions(configs.get(first.environment.environmentId) ?? null, null, first.projectId)
        .length > 0,
    pick: () => {
      if (first === undefined) return;
      openModelPickerForDraft({
        environmentId: first.environment.environmentId,
        projectId: first.projectId,
        selection: state.selection,
        onSelectModel: save,
      });
    },
    reset: () =>
      void saveSettings(environments, (current) =>
        planScopedSettingsClear(
          scope,
          current,
          ["defaultModelSelection"],
          { canWrite: canWriteSettingsNow },
          mNow,
        ),
      ),
  };
}
