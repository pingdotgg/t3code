import { useAtomValue } from "@effect/atom-react";
import {
  environmentWithoutModel,
  projectModelState,
} from "@t3tools/client-runtime/project-model-settings";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { alert } from "../../ui/uikit.ts";
import { buildModelOptions, findModelOption } from "../modelPicker/modelOptions.ts";
import { openModelPickerForDraft } from "../modelPicker/ModelPicker.tsx";
import { settingsTargetsAtom } from "./EnvironmentPicker.tsx";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
} from "./scopedServerSettings.ts";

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

/** Reports the first failure; the environments before it keep the new value. */
async function writeAll(
  writes: ReturnType<typeof planMobileScopedSettingsPatch>,
  labelOf: (environmentId: string) => string,
) {
  const results = await Promise.all(
    writes.map(async ({ environmentId, patch }) => ({
      environmentId,
      result: await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch } },
        { reportFailure: false },
      ),
    })),
  );
  const failures = results.flatMap(({ environmentId, result }) =>
    result._tag === "Failure" && !isAtomCommandInterrupted(result)
      ? [`${labelOf(environmentId)}: ${atomCommandFailureMessage(result, mNow)}`]
      : [],
  );
  if (failures.length > 0) alert(mNow(msg("Could not save settings")), failures.join("\n\n"));
}

/** A project's checkouts with the models each can run now. */
function readModelTargets(
  environments: Atom.Type<typeof settingsTargetsAtom>,
  members: ReadonlyArray<EnvironmentProject>,
  configs: Atom.Type<typeof environmentServerConfigsAtom>,
) {
  const targets = resolveMobileSettingsTargets(environments, members);
  const models = targets.map((target) => {
    const config = configs.get(target.environment.environmentId) ?? null;
    const find = (selection: ModelSelection) =>
      findModelOption(config, buildModelOptions(config, selection, target.projectId), selection);
    return {
      label: target.environment.label,
      settings: target.settings,
      source: target.sources.defaultModelSelection === "project" ? "project" : "environment",
      modelLabel: (selection: ModelSelection) => find(selection)?.label ?? null,
      canRun: (selection: ModelSelection) => find(selection) !== null,
    } as const;
  });
  return { models, targets };
}

const lockReason = (
  targets: ReturnType<typeof readModelTargets>["targets"],
  writers: Atom.Type<typeof settingsWritersAtom>,
  m: ReturnType<typeof useMessages>,
): string | null =>
  managedSettingReason(targets, ["defaultModelSelection"], m) ??
  (targets.some((target) => !writers.has(target.environment.environmentId))
    ? m(msg("Your session on this environment cannot change its settings."))
    : null);

/** The model new threads of a project start with, and how to change or reset it. */
export function useProjectModel(members: ReadonlyArray<EnvironmentProject>) {
  const m = useMessages();
  const environments = useAtomValue(settingsTargetsAtom);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const writers = useAtomValue(settingsWritersAtom);
  const { models, targets } = readModelTargets(environments, members, configs);
  const state = projectModelState(models, m);
  const labelOf = (id: string) =>
    environments.find((entry) => entry.environmentId === id)?.label ?? id;
  const save = (selection: ModelSelection) => {
    // The picker keeps this callback while it is open, so read what is there now.
    const { models, targets } = readModelTargets(
      appAtomRegistry.get(settingsTargetsAtom),
      members,
      appAtomRegistry.get(environmentServerConfigsAtom),
    );
    const lock = lockReason(targets, appAtomRegistry.get(settingsWritersAtom), mNow);
    if (lock !== null) {
      alert(mNow(msg("Model not saved")), lock);
      return;
    }
    const missing = environmentWithoutModel(models, selection);
    if (missing !== null) {
      alert(
        mNow(msg("Model not saved")),
        mNow(msg`${{ environment: missing }} doesn't have this model. Pick another one.`),
      );
      return;
    }
    void writeAll(
      planMobileScopedSettingsPatch(targets, true, { defaultModelSelection: selection }),
      labelOf,
    );
  };
  const [first] = targets;
  return {
    ...state,
    /** Why the model can't be changed here, or null. */
    lock: lockReason(targets, writers, m),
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
        runtimeMode: null,
        onSelectModel: save,
        onUpdateRuntimeMode: () => undefined,
      });
    },
    reset: () =>
      void writeAll(planMobileScopedSettingsClear(targets, ["defaultModelSelection"]), labelOf),
  };
}
