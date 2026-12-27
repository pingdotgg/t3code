import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useGT } from "gt-react";

import { ProviderSettingsPanel } from "./ProviderSettingsPanel";
import { SettingsLoadingNotice, SettingsPageContainer } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

/** Provider settings for the surrounding settings scope, as the Providers route shows them. */
export function ScopedProviderSettingsPanel(props: {
  readonly instanceId?: ProviderInstanceId | undefined;
}) {
  const { environment, scope, configPending } = useSettingsScope();
  const gt = useGT();
  if (!environment && configPending) {
    return (
      <SettingsPageContainer>
        <SettingsLoadingNotice />
      </SettingsPageContainer>
    );
  }
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt`Reconnect ${{ label: scope.label }} to set up its providers.`
          : gt`Connect an environment to set up its providers.`}
      </p>
    );
  }
  return (
    <ProviderSettingsPanel
      environmentId={environment.environmentId}
      instanceId={props.instanceId}
      projectIds={
        scope.kind === "project" || scope.kind === "checkout"
          ? scope.members
              .filter((member) => member.environmentId === environment.environmentId)
              .map((member) => member.id)
          : []
      }
    />
  );
}
