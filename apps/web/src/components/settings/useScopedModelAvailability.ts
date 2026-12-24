import { modelSettingRefusal } from "@t3tools/client-runtime/settings-models";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderCheckoutInvestigationCapable } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { useMessages } from "gt-react";

import { mergeEnvironmentSettings } from "../../hooks/useSettings";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { useSettingsScope } from "./SettingsScopeContext";

export function useScopedModelDisabledReason(
  settings: UnifiedSettings,
  entries: readonly ProviderInstanceEntry[],
  textGeneration = false,
  requireCheckoutInvestigation = false,
) {
  const m = useMessages();
  const { targets } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const scoped = targets.map((target) => ({
    label: target.label,
    projectId: target.projectId,
    settings: mergeEnvironmentSettings(target.settings, settings),
    providers: providersByEnvironment.get(target.environmentId) ?? null,
  }));
  const shown = {
    label: "",
    projectId: null,
    settings,
    providers: entries.map((entry) => entry.snapshot),
  };
  return (instanceId: ProviderInstanceId, model: string): string | null =>
    modelSettingRefusal(
      {
        targets: scoped,
        shown,
        selection: { instanceId, model },
        textGeneration,
        ...(requireCheckoutInvestigation
          ? { accepts: isProviderCheckoutInvestigationCapable }
          : {}),
      },
      m,
    );
}
