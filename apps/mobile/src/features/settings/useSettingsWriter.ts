import { useGT, useMessages } from "gt-react-native";
import {
  environmentWriteFailure,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";

import * as Dialog from "../../components/ui/Dialog";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  planServerSettingsWrites,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";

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

/** Saves to each environment and resolves to whether all did; an alert says which did not. */
/** Saves to each environment and resolves to whether all did; an alert says which did not. */
export function useSettingsWriter() {
  const gt = useGT();
  const m = useMessages();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "environment settings update",
    reportFailure: true,
  });

  return async (
    targets: readonly ScopedMobileSettingsTarget[],
    writes: readonly SettingsWrite[],
    /** What an environment saved, which its settings here can take a moment to show. */
    onSaved?: (reply: {
      readonly environmentId: EnvironmentId;
      readonly settings: ServerSettings;
    }) => void,
  ) => {
    let saved = true;
    const outcomes = await Promise.all(
      writes.map(async (entry) => {
        const result = await updateSettings({
          environmentId: entry.environmentId,
          input: { patch: entry.patch },
        });
        if (result._tag !== "Failure") {
          onSaved?.({ environmentId: entry.environmentId, settings: result.value });
          return null;
        }
        // A dropped connection counts too: the environment may not have saved it.
        const label = environmentLabel(targets, entry.environmentId);
        const error = formatEnvironmentQueryError(result.cause, m);
        return gt`${{ environment: label }}: ${{ error }}`;
      }),
    );
    const failures = outcomes.filter((outcome) => outcome !== null);
    if (failures.length > 0) {
      Dialog.alert(gt`Could not save settings`, failures.join("\n\n"));
    }
    return failures.length === 0;
  };
}

/** What the Settings filter selects, and a save to all of it, for a form opened from a page. */
export function useScopedSettings() {
  const gt = useGT();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const writeSettings = useSettingsWriter();
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    selectedProjectKey === null
      ? null
      : (projectGroups
          .find((group) => group.key === selectedProjectKey)
          ?.members.map((member) => member.project) ?? []),
  );
  const save = async (patch: ServerSettingsPatch) => {
    if (targets.length === 0) {
      Dialog.alert(
        gt`Could not save settings`,
        gt`The environment is not connected. Reconnect it and try again.`,
      );
      return false;
    }
    return writeSettings(
      targets,
      planServerSettingsWrites(targets, selectedProjectKey !== null, patch),
    );
  };
  return { targets, save };
}
