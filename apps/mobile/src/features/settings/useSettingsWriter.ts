import { useGT, useMessages } from "gt-react-native";
import {
  environmentWriteFailure,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import { replanScopedWrite } from "@t3tools/client-runtime/scoped-settings";
import { createSettingsSaveQueue } from "@t3tools/client-runtime/settings-save-queue";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  planServerSettingsWrites,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";

type Targets = readonly ScopedMobileSettingsTarget[];

interface SettingsWrite {
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}

/** What to save. A function is run again when the save's turn comes, on the newest settings. */
type SettingsWrites = readonly SettingsWrite[] | ((targets: Targets) => readonly SettingsWrite[]);

const environmentLabel = (targets: Targets, environmentId: EnvironmentId) =>
  targets.find((target) => target.environment.environmentId === environmentId)?.environment.label ??
  environmentId;

/** Every save that sends a setting whole goes through this, so none is built from older settings. */
export const queueSettingsSave = createSettingsSaveQueue((environmentId) =>
  appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
);

function useQueuedSave() {
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "environment settings update",
    reportFailure: true,
  });
  return (targets: Targets, writes: SettingsWrites) => {
    const plan = typeof writes === "function" ? writes : () => writes;
    return {
      writes: plan(targets),
      save: (write: SettingsWrite) =>
        queueSettingsSave(
          write.environmentId,
          (settings) => replanScopedWrite(targets, plan, write, settings),
          (patch) => updateSettings({ environmentId: write.environmentId, input: { patch } }),
        ),
    };
  };
}

/** For a form: resolves what to show when a write did not land, or null once all did. */
export function useSettingsSave() {
  const m = useMessages();
  const queued = useQueuedSave();
  return async (targets: Targets, planned: SettingsWrites): Promise<string | null> => {
    const { writes, save } = queued(targets, planned);
    const outcome = await writeToEnvironments(
      writes.map((write) => ({
        ...write,
        label: environmentLabel(targets, write.environmentId),
      })),
      save,
    );
    return environmentWriteFailure(outcome, m)?.message ?? null;
  };
}

/** Saves to each environment and resolves to whether all did; an alert says which did not. */
export function useSettingsWriter() {
  const gt = useGT();
  const m = useMessages();
  const queued = useQueuedSave();
  return async (
    targets: Targets,
    planned: SettingsWrites,
    /** What an environment saved, which its settings here can take a moment to show. */
    onSaved?: (reply: {
      readonly environmentId: EnvironmentId;
      readonly settings: ServerSettings;
    }) => void,
  ) => {
    const { writes, save } = queued(targets, planned);
    const outcomes = await Promise.all(
      writes.map(async (write) => {
        const result = await save(write);
        if (result._tag !== "Failure") {
          onSaved?.({ environmentId: write.environmentId, settings: result.value });
          return null;
        }
        // A dropped connection counts too: the environment may not have saved it.
        const label = environmentLabel(targets, write.environmentId);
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
    return writeSettings(targets, (current) =>
      planServerSettingsWrites(current, selectedProjectKey !== null, patch),
    );
  };
  return { targets, save };
}
