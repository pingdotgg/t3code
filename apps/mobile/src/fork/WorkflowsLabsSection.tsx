/* oxlint-disable t3code/no-untranslated-copy -- fork-only mobile Workflows toggle stays English outside upstream catalogs (FORK.md) */
import { AuthSettingsWriteScope, isManagedSettingPath } from "@t3tools/contracts";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { SettingsSection } from "../features/settings/components/SettingsSection";
import { SettingsSwitchRow } from "../features/settings/components/SettingsSwitchRow";
import { useEnvironments } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useEnvironmentsWithScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { selectWorkflowsControlEnvironments } from "../features/bots/botsScreenModel";

/** Per-server Workflows switch for iPhone/iPad: turning it on installs the release's bundled bots on that server. */
export function WorkflowsLabsSection(props: { readonly onlyWhenOff?: boolean }) {
  const { environments } = useEnvironments();
  const onlyWhenOff = props.onlyWhenOff === true;
  const supported = selectWorkflowsControlEnvironments(environments, onlyWhenOff);
  const writable = useEnvironmentsWithScope(supported, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "workflowsEnabled update",
    reportFailure: true,
  });
  if (supported.length === 0) return null;
  return (
    <View className={onlyWhenOff ? "gap-3 px-5 pt-4" : "gap-3"}>
      <SettingsSection title={onlyWhenOff ? "Workflows" : "Beta: Workflows"}>
        {supported.map((environment) => {
          const policy = environment.serverConfig?.managedPolicy;
          const managed = isManagedSettingPath(policy, "workflowsEnabled");
          const canWrite = writable.has(environment.environmentId);
          return (
            <SettingsSwitchRow
              key={environment.environmentId}
              icon="arrow.triangle.branch"
              label={environment.label}
              {...(managed
                ? { subtitle: `Managed by ${policy?.organization ?? "your organization"}.` }
                : !canWrite
                  ? { subtitle: "This session can't change server settings." }
                  : {})}
              value={environment.serverConfig?.settings.workflowsEnabled === true}
              disabled={managed || !canWrite}
              onValueChange={(value) =>
                void updateSettings({
                  environmentId: environment.environmentId,
                  input: { patch: { workflowsEnabled: value } },
                })
              }
            />
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        Run multi-step workflows and project bots on each server. Turning it on installs the
        release's bundled bots automatically.
      </Text>
    </View>
  );
}
