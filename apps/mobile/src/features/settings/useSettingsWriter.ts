import { useGT, useMessages } from "gt-react-native";
import {
  environmentWriteFailure,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";

interface SettingsWrite {
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}

const environmentLabel = (
  targets: readonly ScopedMobileSettingsTarget[],
  environmentId: EnvironmentId,
) =>
  targets.find((target) => target.environment.environmentId === environmentId)?.environment.label ??
  environmentId;

/** For a form: resolves what to show when a write did not land, or null once all did. */
export function useSettingsSave() {
  const m = useMessages();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "environment settings update",
    reportFailure: true,
  });
  return async (
    targets: readonly ScopedMobileSettingsTarget[],
    writes: readonly SettingsWrite[],
  ): Promise<string | null> => {
    const outcome = await writeToEnvironments(
      writes.map((write) => ({
        environmentId: write.environmentId,
        label: environmentLabel(targets, write.environmentId),
        patch: write.patch,
      })),
      ({ environmentId, patch }) => updateSettings({ environmentId, input: { patch } }),
    );
    return environmentWriteFailure(outcome, m)?.message ?? null;
  };
}

/** Saves to each environment and resolves to whether all of them took it. */
export function useSettingsWriter() {
  const gt = useGT();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "environment settings update",
    reportFailure: true,
  });

  return async (
    targets: readonly ScopedMobileSettingsTarget[],
    writes: readonly SettingsWrite[],
  ) => {
    let saved = true;
    const outcomes = await Promise.all(
      writes.map(async (entry) => {
        const result = await updateSettings({
          environmentId: entry.environmentId,
          input: { patch: entry.patch },
        });
        if (result._tag !== "Failure") return null;
        saved = false;
        if (isAtomCommandInterrupted(result)) return null;
        const label = environmentLabel(targets, entry.environmentId);
        const error = squashAtomCommandFailure(result);
        return gt`${{ environment: label }}: ${{ error: error instanceof Error ? error.message : String(error) }}`;
      }),
    );
    const failures = outcomes.filter((outcome) => outcome !== null);
    if (failures.length > 0) {
      Dialog.alert(gt`Could not save settings`, failures.join("\n\n"));
    }
    return saved;
  };
}
