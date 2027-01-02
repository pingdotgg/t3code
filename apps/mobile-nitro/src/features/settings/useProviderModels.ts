import {
  describeProviderInstance,
  providerInstanceFailureText,
  selectedProjectIds,
} from "@t3tools/client-runtime/provider-instance-settings";
import {
  type ModelPreferenceWrite,
  outstandingModelWrites,
  providerModelLists,
  providerModelLocks,
  settleModelWrite,
} from "@t3tools/client-runtime/provider-models";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { alert } from "../../ui/uikit.ts";
import { type SettingsTarget, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { mirrorNitroModelFavorites } from "./mirrorModelFavorites.ts";
import { saveEnvironmentSettings } from "./settingsWrites.ts";
import { useProviderInstanceEditor } from "./useProviderInstanceEditor.ts";

/** A provider's models and the changes to them, or null once the provider is gone. */
export function useProviderModels(
  environment: SettingsTarget,
  instanceId: ProviderInstanceId,
  readOnly: boolean,
) {
  const m = useMessages();
  const { environmentId, serverConfig } = environment;
  const { settings } = serverConfig;
  const { projectGroups, selectedProjectKey } = useSettingsScopeFilter();
  const projectIds = selectedProjectIds(projectGroups, selectedProjectKey, environmentId);
  const { row, providers, save } = useProviderInstanceEditor(environment, instanceId, projectIds);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const [storedWrites, setWrites] = useState<ReadonlyArray<ModelPreferenceWrite>>([]);
  const writes = outstandingModelWrites(storedWrites, settings);
  if (writes !== storedWrites) setWrites(writes);
  if (row === undefined) return null;

  const description = describeProviderInstance(
    { config: serverConfig, providers, row, projectIds },
    m,
  );
  return {
    description,
    lists: providerModelLists({ description, providers, settings, writes }),
    providers,
    settings,
    locks: providerModelLocks({
      description,
      policy: serverConfig.managedPolicy,
      environment: environment.label,
      readOnly,
      canWriteSettings,
    }),
    saveInstance: save,
    /** Hides, stars or orders models. The page shows it at once and takes it back if it fails. */
    write: async (patch: ServerSettingsPatch, options?: { readonly mirrorFavorites?: boolean }) => {
      setWrites((current) => [...current, { patch, saved: null }]);
      const result = await saveEnvironmentSettings(environmentId, patch);
      const latest = appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));
      setWrites((current) =>
        settleModelWrite(current, patch, result._tag === "Success" ? (latest ?? settings) : null),
      );
      if (result._tag === "Success") {
        if (options?.mirrorFavorites !== false && patch.setModelFavorites?.length) {
          mirrorNitroModelFavorites(appAtomRegistry, environmentId, patch.setModelFavorites);
        }
        return;
      }
      alert(
        mNow(msg("Model preferences not saved")),
        providerInstanceFailureText(result, mNow) ??
          mNow(msg("The connection dropped before this finished.")),
      );
    },
  };
}
