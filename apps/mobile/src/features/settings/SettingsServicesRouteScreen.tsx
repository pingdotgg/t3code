import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import { presentScheduledTaskService } from "@t3tools/client-runtime/scheduled-task-clock";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironments } from "../../state/environments";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { SandboxServices } from "./SandboxServices";

export function SettingsServicesRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedIds } = useSettingsEnvironmentFilter();
  const { environments } = useEnvironments();
  const selected = environments.filter(
    (environment) => selectedIds === null || selectedIds.has(environment.environmentId),
  );
  return (
    <SettingsScreen title={gt`Services`} menus={[environmentMenu]}>
      <ScrollView
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        <Text className="text-sm text-foreground-muted">
          <T>Service connectivity and configuration for each environment.</T>
        </Text>
        {selected.length === 0 ? (
          <Text className="text-base text-foreground-muted">
            <T>Connect an environment to view its services.</T>
          </Text>
        ) : null}
        {selected.map((environment) => (
          <SettingsSection key={environment.environmentId} title={environment.label}>
            <View className="gap-1 px-4 py-3">
              <Text className="text-xs text-foreground-muted">{gt`Connection to environment`}</Text>
              <Text className="text-sm text-foreground">
                {connectionStatusTitle(environment.connection, m)}
              </Text>
            </View>
            {environment.connection.phase !== "connected" ? (
              <Text className="px-4 pb-4 text-sm text-foreground-muted">
                <T>Reconnect this environment to view current service status.</T>
              </Text>
            ) : environment.serverConfig === null ? (
              <Text className="px-4 pb-4 text-sm text-foreground-muted">
                <T>Loading service status…</T>
              </Text>
            ) : (
              <>
                <TaskClockService environmentId={environment.environmentId} />
                <SandboxServices
                  environmentId={environment.environmentId}
                  capabilities={environment.serverConfig.environment.capabilities}
                />
              </>
            )}
          </SettingsSection>
        ))}
      </ScrollView>
    </SettingsScreen>
  );
}

function TaskClockService({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationReadScope);
  return canRead ? (
    <TaskClockServiceStatus environmentId={environmentId} />
  ) : (
    <Text className="px-4 pb-4 text-sm text-foreground-muted">
      {denied ? gt`Permission required` : gt`Checking access…`}
    </Text>
  );
}

function TaskClockServiceStatus({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const formatTime = useMessageTimeFormatter();
  const query = useEnvironmentQuery(
    serverEnvironment.scheduledTaskClockLive({ environmentId, input: {} }),
  );
  if (query.error !== null) {
    return (
      <View>
        <Text className="px-4 pb-4 text-sm text-danger-foreground">
          {gt`Could not load service status: ${{ error: query.error }}`}
        </Text>
        <SettingsRow icon="arrow.clockwise" label={gt`Retry`} onPress={query.refresh} />
      </View>
    );
  }
  if (query.data === null) {
    return (
      <Text className="px-4 pb-4 text-sm text-foreground-muted">{gt`Loading service status…`}</Text>
    );
  }
  const service = presentScheduledTaskService(query.data, m);
  return (
    <View className="gap-4 border-t border-border-subtle px-4 py-4">
      <View className="gap-1">
        <Text className="text-base font-t3-semibold text-foreground">{service.name}</Text>
        <Text className="text-sm text-foreground-muted">{service.description}</Text>
      </View>
      <View className="gap-1">
        <Text
          className={
            service.tone === "warning"
              ? "text-sm font-t3-medium text-warning-foreground"
              : "text-sm font-t3-medium text-foreground"
          }
        >
          {service.connectionLabel}
        </Text>
        <Text className="text-sm text-foreground-muted">{service.summary}</Text>
        {service.issues.map((issue) => (
          <Text key={issue} className="text-sm text-warning-foreground">
            {issue}
          </Text>
        ))}
      </View>
      {service.lastSyncedAt === undefined ? null : (
        <View className="gap-1">
          <Text className="text-xs text-foreground-muted">
            <T>Last synced</T>
          </Text>
          <Text selectable className="text-sm text-foreground">
            {formatTime(service.lastSyncedAt)}
          </Text>
        </View>
      )}
      {service.details.map((detail) => (
        <View key={detail.label} className="gap-1">
          <Text className="text-xs text-foreground-muted">{detail.label}</Text>
          <Text selectable className="text-sm text-foreground">
            {detail.value}
          </Text>
        </View>
      ))}
      {query.data.kind === "trogon" && !service.configurationAvailable ? (
        <Text className="text-sm text-foreground-muted">
          <T>Update this server to view its connection configuration.</T>
        </Text>
      ) : null}
      <View className="gap-1">
        <Text className="text-sm font-t3-medium text-foreground">
          <T>Configuration</T>
        </Text>
        <Text className="text-sm text-foreground-muted">
          <T>Configure the task clock in this server's environment, then restart the server.</T>
        </Text>
        {query.data.kind === "trogon" ? (
          <Text className="text-sm text-foreground-muted">
            <T>
              Manage the credential provider in Settings, Secrets on the server's desktop or web
              app.
            </T>
          </Text>
        ) : null}
      </View>
      <SettingsRow
        icon="arrow.up.right"
        label={gt`Setup guide`}
        onPress={() =>
          void tryOpenExternalUrl(
            "https://github.com/TrogonStack/t3code/blob/main/docs/operations/06_trogon-task-clock.md",
          )
        }
      />
    </View>
  );
}
