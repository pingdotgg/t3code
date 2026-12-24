import { useGT } from "gt-react-native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { replanScopedWrite } from "@t3tools/client-runtime/scoped-settings";
import {
  createSettingsSaveQueue,
  droppedSettingKeys,
} from "@t3tools/client-runtime/settings-save-queue";

import { appAtomRegistry } from "../../state/atom-registry";
import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";

/** Every save that sends a setting whole goes through this, so none is built from older settings. */
export const queueSettingsSave = createSettingsSaveQueue((environmentId) =>
  appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
);

/**
 * Saves what `plan` makes of the targets, planned again from the newest settings when its turn
 * comes, so it never undoes a save made just before. An alert names the environments that failed; a
 * dropped save only reports back.
 */
export function useSettingsWriter() {
  const gt = useGT();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "environment settings update",
    reportFailure: true,
  });

  return async (
    targets: readonly ScopedMobileSettingsTarget[],
    plan: (targets: readonly ScopedMobileSettingsTarget[]) => readonly {
      readonly environmentId: EnvironmentId;
      readonly patch: ServerSettingsPatch;
    }[],
  ) => {
    let interrupted = false;
    const outcomes = await Promise.all(
      plan(targets).map(async (entry) => {
        let write: { patch: ServerSettingsPatch; previous: ServerSettings } | null = null;
        const result = await queueSettingsSave(
          entry.environmentId,
          (settings) => {
            const patch = replanScopedWrite(targets, plan, entry, settings);
            write = settings && { patch, previous: settings };
            return patch;
          },
          (patch) => updateSettings({ environmentId: entry.environmentId, input: { patch } }),
        );
        const label =
          targets.find((target) => target.environment.environmentId === entry.environmentId)
            ?.environment.label ?? entry.environmentId;
        if (result._tag !== "Failure") {
          return write !== null && droppedSettingKeys(write, result.value).length > 0
            ? `${label}: ${gt`This environment does not support this setting. Update T3 Code on it.`}`
            : null;
        }
        if (isAtomCommandInterrupted(result)) {
          interrupted = true;
          return null;
        }
        const error = squashAtomCommandFailure(result);
        return gt`${{ environment: label }}: ${{ error: error instanceof Error ? error.message : String(error) }}`;
      }),
    );
    const failures = outcomes.filter((outcome) => outcome !== null);
    if (failures.length > 0) {
      Dialog.alert(gt`Could not save settings`, failures.join("\n\n"));
    }
    return failures.length > 0 ? "failed" : interrupted ? "interrupted" : "saved";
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
    const outcome = await writeSettings(targets, (current) =>
      planMobileScopedSettingsPatch(current, selectedProjectKey !== null, patch),
    );
    if (outcome === "interrupted") {
      Dialog.alert(gt`Could not save settings`, gt`The connection dropped before this finished.`);
    }
    return outcome === "saved";
  };
  return { targets, save };
}
