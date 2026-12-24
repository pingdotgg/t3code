import { planScopedSettingsChange } from "@t3tools/client-runtime/state/scoped-server-settings";
import {
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";

import { canWriteSettingsNow, useScopedSettingsTargets } from "./useScopedSettingsTargets";
import { useSettingsWriter } from "./useSettingsWriter";

/**
 * Server settings of everything the Settings filter selects. A write goes to every target that
 * allows it and shows at once; `write` resolves false, after saying why, when one didn't save it.
 */
export function useScopedServerSettings() {
  const gt = useGT();
  const m = useMessages();
  const save = useSettingsWriter();
  const {
    availability,
    projectSelected,
    scope,
    scopeConfigPending,
    selectedProject,
    selectedTargets,
    targets,
    writableEnvironments,
  } = useScopedSettingsTargets();

  const lockedReason = (key: keyof ServerSettings): string | undefined => {
    const { disabled, note } = availability([key]);
    if (targets.length > 0 && disabled) return note;
    return projectSelected &&
      !PROJECT_SCOPED_SERVER_SETTING_KEYS.includes(key as ProjectScopedServerSettingKey)
      ? gt`Environment-wide setting. Select All projects to change it.`
      : undefined;
  };

  return {
    targets,
    projectLabel: projectSelected ? (selectedProject?.label ?? gt`Unavailable project`) : null,
    pending: scopeConfigPending,
    /** The environments this client may change. */
    writable: writableEnvironments,
    lockedReason,
    /** `change` gets the settings a target has when the save's turn comes, so it can run twice. */
    write: (change: (settings: ServerSettings) => ServerSettingsPatch | null) =>
      save(selectedTargets, (current) =>
        planScopedSettingsChange(scope, current, change, { canWrite: canWriteSettingsNow }, m),
      ),
  };
}
