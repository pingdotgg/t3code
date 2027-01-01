import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { T, useGT } from "gt-react";

import { useProjectVisibility } from "../../hooks/useProjectVisibility";
import {
  projectVisibilityKeys,
  type SidebarProjectGroupMember,
} from "../../sidebarProjectGrouping";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { settingsScopeEnvironmentLabels } from "./settingsScopeAxis";

export function ProjectVisibilitySettings(props: {
  readonly projectKey: string;
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments, canSetProjectVisibility, setProjectVisible } = useProjectVisibility();
  const keys = projectVisibilityKeys(props.projectKey, props.members);
  const primaryFirst = environments.toSorted(
    (left, right) =>
      Number(right.environmentId === primaryEnvironmentId) -
      Number(left.environmentId === primaryEnvironmentId),
  );

  return (
    <SettingsSection title={gt`Visibility`}>
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <T>
          Choose which environments show this project and its threads. Turning one off hides them in
          the app on that machine. Nothing is deleted.
        </T>
      </p>
      {primaryFirst.map((environment) => {
        const { environmentId, serverConfig } = environment;
        const labels = settingsScopeEnvironmentLabels(environment, environments);
        const connected = environment.connection.phase === "connected" && serverConfig !== null;
        const supported = serverConfig?.environment.capabilities.projectVisibility === true;
        const hiddenKeys = serverConfig?.settings.hiddenProjectKeys ?? [];
        return (
          <SettingsRow
            key={environmentId}
            title={
              <span className="flex min-w-0 items-center gap-2">
                <EnvironmentMachineIcon
                  aria-hidden
                  kind={resolveEnvironmentMachineKind(serverConfig)}
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
                <span dir="auto" className="truncate">
                  {labels.primary}
                </span>
              </span>
            }
            description={
              !connected
                ? gt`Connect this environment to change it.`
                : !supported
                  ? gt`Update T3 Code on this environment to change it.`
                  : environmentId === primaryEnvironmentId
                    ? gt`This machine`
                    : labels.secondary || undefined
            }
            control={
              <Switch
                checked={!keys.some((key) => hiddenKeys.includes(key))}
                disabled={!canSetProjectVisibility(environmentId)}
                onCheckedChange={(checked) =>
                  void setProjectVisible(environmentId, keys, Boolean(checked))
                }
                aria-label={gt`Show in ${{ environment: labels.primary }}`}
              />
            }
          />
        );
      })}
    </SettingsSection>
  );
}
