import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { useEnvironments } from "../../state/environments";
import { MachineScope, useSettingsScope } from "./SettingsScopeContext";
import {
  SettingsMachineGroupContext,
  SettingsPageContainer,
  SettingsPageIntroContext,
} from "./settingsLayout";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";

/**
 * A page about one machine, repeated for every machine in scope. Inside a group the page's own
 * `SettingsPageContainer` draws the machine's heading in place of the page's.
 */
export function EachMachine({
  intro,
  children,
}: {
  readonly intro?: ReactNode;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { availableEnvironments, connectedEnvironments, scope } = useSettingsScope();
  const { environments } = useEnvironments();
  const offline = availableEnvironments.filter(
    ({ environmentId }) =>
      scope.environmentIds.includes(environmentId) &&
      !connectedEnvironments.some((connected) => connected.environmentId === environmentId),
  );
  // One machine left of several still says which one it is.
  if (connectedEnvironments.length + offline.length < 2 || connectedEnvironments.length === 0)
    return <SettingsPageIntroContext value={intro}>{children}</SettingsPageIntroContext>;
  return (
    <SettingsPageContainer intro={intro} className="gap-8 @lg/settings-page:gap-12">
      {connectedEnvironments.map((environment, index) => (
        <MachineScope key={environment.environmentId} environmentId={environment.environmentId}>
          <SettingsMachineGroupContext
            value={{
              label: settingsScopeEnvironmentLabel(environment, environments),
              kind: resolveEnvironmentMachineKind(environment.serverConfig),
              first: index === 0,
            }}
          >
            {children}
          </SettingsMachineGroupContext>
        </MachineScope>
      ))}
      {offline.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          {gt`Offline: ${{ machines: offline.map((environment) => settingsScopeEnvironmentLabel(environment, environments)).join(", ") }}`}
        </p>
      ) : null}
    </SettingsPageContainer>
  );
}
