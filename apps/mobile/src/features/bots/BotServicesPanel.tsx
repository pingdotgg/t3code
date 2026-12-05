import { buildBotConnectionRows } from "@t3tools/client-runtime/state/bot-platform";
import type {
  BotId,
  BotMcpBotSwitch,
  BotMcpConnection,
  BotProfile,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { confirm } from "../../components/ui/Dialog";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { BotSignInCard } from "./BotSignInCard";
import { botCommandError } from "./use-bot-platform";

const STATE_LABELS = {
  needs_sign_in: msg("Needs sign-in"),
  connected: msg("Connected", { $context: "service connection state" }),
  sign_in_expired: msg("Sign-in expired"),
  unreachable: msg("Unreachable", { $context: "service connection state" }),
} as const;

function ConnectionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly connection: BotMcpConnection;
  readonly switches: ReadonlyArray<BotMcpBotSwitch>;
  /** The bots whose switches show: one in a bot's inspector, every bot in Settings. */
  readonly bots: ReadonlyArray<BotProfile>;
  readonly signInBotId?: BotId;
  readonly threadId?: ThreadId;
  readonly removable: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const setSwitch = useAtomCommand(botPlatformEnvironment.connectionsSetBotSwitch, {
    reportFailure: false,
  });
  const refresh = useAtomCommand(botPlatformEnvironment.connectionsRefresh, {
    reportFailure: false,
  });
  const remove = useAtomCommand(botPlatformEnvironment.connectionsRemove, {
    reportFailure: false,
  });
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { connection, environmentId } = props;
  const isStaticAuth = connection.authMode === "bearer" || connection.authMode === "headers";
  const needsSignIn =
    !isStaticAuth &&
    (connection.state === "needs_sign_in" || connection.state === "sign_in_expired");
  const refreshService = async () => {
    setRefreshing(true);
    setError(null);
    const result = await refresh({ environmentId, input: { connectionId: connection.id } });
    setRefreshing(false);
    setError(botCommandError(result, m));
  };
  const toggle = async (botId: BotId, enabled: boolean) => {
    setError(null);
    const result = await setSwitch({
      environmentId,
      input: { botId, connectionId: connection.id, enabled },
    });
    setError(botCommandError(result, m));
  };
  const removeService = () =>
    confirm({
      title: gt("Remove {service}?", { service: connection.name }),
      message: gt("Every bot loses access to this service and its sign-in is deleted."),
      confirmText: gt("Remove"),
      destructive: true,
      onConfirm: () => {
        void remove({ environmentId, input: { connectionId: connection.id } }).then((result) =>
          setError(botCommandError(result, m)),
        );
      },
    });
  return (
    <View className="gap-2">
      <SettingsSection
        title={connection.name}
        trailing={
          <Text className="px-2 text-xs text-foreground-muted">
            {m(STATE_LABELS[connection.state])}
          </Text>
        }
        footer={connection.lastError ?? undefined}
      >
        <View className="px-4 py-3">
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {connection.serverUrl}
          </Text>
        </View>
        {props.bots.map((bot) => {
          const row = buildBotConnectionRows({
            connections: [connection],
            switches: props.switches,
            botId: bot.id,
          })[0];
          return (
            <View key={bot.id} className="border-t border-border-subtle">
              <ListToggleRow
                label={props.bots.length === 1 ? gt("Use with this bot") : bot.name}
                value={row?.enabled ?? false}
                onValueChange={(enabled) => void toggle(bot.id, enabled)}
              />
            </View>
          );
        })}
      </SettingsSection>
      {needsSignIn ? (
        <BotSignInCard
          environmentId={environmentId}
          connection={connection}
          {...(props.signInBotId === undefined ? {} : { botId: props.signInBotId })}
          {...(props.threadId === undefined ? {} : { threadId: props.threadId })}
        />
      ) : null}
      <View className="flex-row gap-2">
        <View className="flex-1">
          <Button
            label={gt("Refresh tools")}
            tone="secondary"
            size="compact"
            loading={refreshing}
            disabled={refreshing}
            onPress={() => void refreshService()}
          />
        </View>
        {props.removable ? (
          <View className="flex-1">
            <Button
              label={gt("Remove service")}
              tone="danger"
              size="compact"
              onPress={removeService}
            />
          </View>
        ) : null}
      </View>
      {error === null ? null : (
        <Text accessibilityRole="alert" className="px-1 text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </View>
  );
}

/** Shared bot services with their sign-in state and per-bot switches. */
export function BotServicesPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly bots: ReadonlyArray<BotProfile>;
  /** Set in a bot's inspector: sign-ins started here are tied to that bot and thread. */
  readonly bot?: BotProfile;
  readonly threadId?: ThreadId;
}) {
  const gt = useGT();
  const list = useEnvironmentQuery(
    botPlatformEnvironment.connectionsList({
      environmentId: props.environmentId,
      input: props.bot === undefined ? {} : { botId: props.bot.id },
    }),
  );
  const connections = list.data?.connections ?? [];
  if (list.error !== null && list.data === null) {
    return <Text className="px-1 text-sm text-danger-foreground">{list.error}</Text>;
  }
  if (connections.length === 0) {
    return (
      <Text className="px-1 py-2 text-sm text-foreground-muted">
        {gt("No services added yet.")}
      </Text>
    );
  }
  return (
    <View className="gap-5">
      {connections.map((connection) => (
        <ConnectionCard
          key={connection.id}
          environmentId={props.environmentId}
          connection={connection}
          switches={list.data?.switches ?? []}
          bots={props.bot === undefined ? props.bots : [props.bot]}
          {...(props.bot === undefined ? {} : { signInBotId: props.bot.id })}
          {...(props.threadId === undefined ? {} : { threadId: props.threadId })}
          removable={props.bot === undefined}
        />
      ))}
    </View>
  );
}
