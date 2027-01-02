import { useAtomValue } from "@effect/atom-react";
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
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { type SettingsTarget, useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { mirrorMobileModelFavorites } from "./mirrorModelFavorites";
import { useProviderInstanceEditor } from "./useProviderInstanceEditor";
import { saveEnvironmentSettings } from "./useSettingsWriter";

/** A provider's models and the changes to them, or null once the provider is gone. */
export function useProviderModels(
  environment: SettingsTarget,
  instanceId: ProviderInstanceId,
  readOnly: boolean,
) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, serverConfig } = environment;
  const { settings } = serverConfig;
  const { projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const projectIds = selectedProjectIds(projectGroups, selectedProjectKey, environmentId);
  const { row, providers, save } = useProviderInstanceEditor(environment, instanceId, projectIds);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const [storedWrites, setWrites] = useState<ReadonlyArray<ModelPreferenceWrite>>([]);
  const writes = outstandingModelWrites(storedWrites, settings);
  if (writes !== storedWrites) setWrites(writes);
  if (row === undefined) return null;

  const description = describeProviderInstance(
    { config: serverConfig, providers, row, projectIds },
    m,
  );
  const lists = providerModelLists({
    description,
    providers,
    settings,
    writes,
    legacyFavorites: AsyncResult.isSuccess(preferences)
      ? preferences.value.modelFavorites
      : undefined,
  });
  return {
    description,
    lists,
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
          mirrorMobileModelFavorites(
            appAtomRegistry,
            environmentId,
            patch.setModelFavorites,
            AsyncResult.isSuccess(preferences) ? preferences.value.modelFavorites : undefined,
          );
        }
        return;
      }
      Dialog.alert(
        gt`Model preferences not saved`,
        providerInstanceFailureText(result, m) ?? gt`The connection dropped before this finished.`,
      );
    },
  };
}

export type ProviderModels = NonNullable<ReturnType<typeof useProviderModels>>;
