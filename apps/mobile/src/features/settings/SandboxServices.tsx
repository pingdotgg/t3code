import {
  keyedSandboxProfiles,
  presentSandboxService,
} from "@t3tools/client-runtime/sandbox-service";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironmentQuery } from "../../state/query";
import { sandboxEnvironment } from "../../state/sandboxes";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import { SettingsRow } from "./components/SettingsRow";
import { useMessageTimeFormatter } from "../threads/useMessageTimeFormatter";

export function SandboxServices(props: {
  readonly environmentId: EnvironmentId;
  readonly capabilities: ExecutionEnvironmentCapabilities;
}) {
  const gt = useGT();
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const denied = useEnvironmentScopeDenied(props.environmentId, AuthOrchestrationReadScope);
  return canRead ? (
    <SandboxStatus {...props} />
  ) : (
    <View className="gap-1 border-t border-border-subtle px-4 py-4">
      <Text className="text-base font-t3-semibold text-foreground">
        <T>Sandboxing</T>
      </Text>
      <Text className="text-sm text-foreground-muted">
        {denied ? gt`Permission required` : gt`Checking access…`}
      </Text>
    </View>
  );
}

function SandboxStatus({
  environmentId,
  capabilities,
}: {
  readonly environmentId: EnvironmentId;
  readonly capabilities: ExecutionEnvironmentCapabilities;
}) {
  const gt = useGT();
  const m = useMessages();
  const formatTime = useMessageTimeFormatter();
  const serviceSupported = capabilities.sandboxServiceStatus === true;
  const inventorySupported = capabilities.sandboxInventory === true;
  const input = { environmentId, input: {} };
  const statusQuery = useEnvironmentQuery(
    serviceSupported ? sandboxEnvironment.serviceStatus(input) : null,
  );
  const inventoryQuery = useEnvironmentQuery(
    !serviceSupported && inventorySupported ? sandboxEnvironment.inventory(input) : null,
  );
  const status = statusQuery.error === null ? statusQuery.data : null;
  const inventory = !serviceSupported && inventoryQuery.error === null ? inventoryQuery.data : null;
  const service = presentSandboxService({ broker: null, inventory, status }, m);
  const query = serviceSupported ? statusQuery : inventoryQuery;
  const failed = query.error !== null;
  const pending =
    (serviceSupported || inventorySupported) &&
    (query.isPending || (query.data === null && query.error === null));
  return (
    <View className="gap-4 border-t border-border-subtle px-4 py-4">
      <View className="gap-1">
        <Text className="text-base font-t3-semibold text-foreground">{service.name}</Text>
        <Text className="text-sm text-foreground-muted">{service.description}</Text>
      </View>
      <View className="gap-1">
        <Text
          className={
            failed || service.tone === "warning"
              ? "text-sm font-t3-medium text-warning-foreground"
              : "text-sm font-t3-medium text-foreground"
          }
        >
          {failed ? gt`Details unavailable` : pending ? gt`Checking…` : service.statusLabel}
        </Text>
        <Text className="text-sm text-foreground-muted">{service.summary}</Text>
        {!serviceSupported ? (
          <Text className="text-sm text-foreground-muted">
            <T>
              Connection and worker heartbeats are unverified on this server. Update it to enable
              connection checks.
            </T>
          </Text>
        ) : null}
        {service.issues.map((issue) => (
          <Text key={issue} className="text-sm text-warning-foreground">
            {issue}
          </Text>
        ))}
      </View>
      {failed ? (
        <Text className="text-sm text-danger-foreground">
          {serviceSupported
            ? gt`Could not check sandbox service connections.`
            : gt`Could not load managed workspace inventory.`}
        </Text>
      ) : null}
      {!serviceSupported && !inventorySupported ? (
        <Text className="text-sm text-foreground-muted">
          <T>Workspace pool inventory is not reported by this server.</T>
        </Text>
      ) : null}
      {keyedSandboxProfiles(service.profiles).map(({ key, profile }) => (
        <View key={key} className="gap-3 rounded-xl border border-border-subtle p-3">
          <View className="gap-1">
            <Text className="text-base font-t3-medium text-foreground">
              {profile.providerLabel}
            </Text>
            <Text selectable className="text-sm text-foreground-muted">
              {profile.profile}
            </Text>
          </View>
          <View className="gap-1">
            <Text className="text-xs text-foreground-muted">
              <T>Gateway connection</T>
            </Text>
            <Text className="text-sm text-foreground">{profile.connectionLabel}</Text>
          </View>
          <View className="gap-1">
            <Text className="text-xs text-foreground-muted">
              <T>Worker heartbeat</T>
            </Text>
            <Text className="text-sm text-foreground">{profile.heartbeatLabel}</Text>
          </View>
          <View className="gap-1">
            <Text className="text-xs text-foreground-muted">
              <T>Checked</T>
            </Text>
            <Text className="text-sm text-foreground">{formatTime(profile.checkedAt)}</Text>
          </View>
          {profile.issues.map((issue) => (
            <Text key={issue} className="text-sm text-warning-foreground">
              {issue}
            </Text>
          ))}
        </View>
      ))}
      {service.details.map((detail) => (
        <View key={detail.label} className="gap-1">
          <Text className="text-xs text-foreground-muted">{detail.label}</Text>
          <Text selectable className="text-sm text-foreground">
            {detail.value}
          </Text>
        </View>
      ))}
      {serviceSupported || inventorySupported ? (
        <SettingsRow
          icon="arrow.clockwise"
          label={serviceSupported ? gt`Check connections` : gt`Refresh inventory`}
          disabled={pending}
          onPress={query.refresh}
        />
      ) : null}
      <Text className="text-sm text-foreground-muted">
        <T>
          Manage sandbox resources and workspace pools in Settings, Sandboxes on this environment's
          desktop or web app.
        </T>
      </Text>
    </View>
  );
}
