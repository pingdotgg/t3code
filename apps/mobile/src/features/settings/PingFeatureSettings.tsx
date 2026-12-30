import { PING_FEATURE_SWITCHES } from "@t3tools/client-runtime/ping-features";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { useGT, useMessages } from "gt-react-native";

import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

/** One section per connected machine with a switch for each Ping feature, off until turned on. */
export function PingFeaturesSections() {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig != null,
  );
  const writable = useEnvironmentsWithScope(connected, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "Ping feature update",
    reportFailure: true,
  });
  return connected.map(({ environmentId, label, serverConfig }) => (
    <SettingsSection key={environmentId} title={gt`Ping on ${{ machine: label }}`}>
      {PING_FEATURE_SWITCHES.map(({ feature, title, description }) => {
        const policy = serverConfig?.managedPolicy;
        const managed = isManagedSettingPath(policy, `pingFeatures.${feature}`);
        return (
          <SettingsSwitchRow
            key={feature}
            label={m(title)}
            subtitle={
              managed ? gt`Managed by ${{ organization: policy?.organization }}.` : m(description)
            }
            value={serverConfig?.settings.pingFeatures[feature] === true}
            disabled={managed || !writable.has(environmentId)}
            onValueChange={(value) =>
              void updateSettings({
                environmentId,
                input: { patch: { pingFeatures: { [feature]: value } } },
              })
            }
          />
        );
      })}
    </SettingsSection>
  ));
}
