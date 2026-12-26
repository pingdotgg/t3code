import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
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
  const { connectedEnvironments } = useSettingsScope();
  const { environments } = useEnvironments();
  if (connectedEnvironments.length < 2)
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
    </SettingsPageContainer>
  );
}
