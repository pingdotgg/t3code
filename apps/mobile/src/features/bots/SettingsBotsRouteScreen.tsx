import {
  botRecentlyActive,
  type ConnectedBot,
  CONNECTED_BOT_ACCESS_LABELS,
  connectedBots,
  MCP_APPS,
  type McpApp,
} from "@t3tools/client-runtime/bot-apps";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope, AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Image, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { useNowMinuteMs } from "../../lib/clock";
import { authEnvironment } from "../../state/auth";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  type SettingsTarget,
  useSettingsEnvironmentFilter,
} from "../settings/settings-environment-filter";
import { BOT_LOGOS } from "./botLogos";
import { BotSetupSheet } from "./BotSetupSheet";

/** The outside bots connected to Cue over MCP, and connecting another, as on web. */
export function SettingsBotsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { availableTargets } = useSettingsEnvironmentFilter();
  const [chosen, setChosen] = useState<EnvironmentId | null>(null);
  const target =
    availableTargets.find((entry) => entry.environmentId === chosen) ?? availableTargets[0];
  return (
    <SettingsScreen
      title={gt`Bots`}
      menus={
        target !== undefined && availableTargets.length > 1
          ? [
              {
                title: gt`Environment`,
                icon: ENVIRONMENT_MACHINE_SYMBOLS[
                  resolveEnvironmentMachineKind(target.serverConfig)
                ],
                items: availableTargets.map((entry) => ({
                  id: entry.environmentId,
                  title: entry.label,
                  selected: entry === target,
                  onPress: () => setChosen(entry.environmentId),
                })),
              },
            ]
          : undefined
      }
    >
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        <Text textRole="footnote" className="px-2 text-foreground-muted">
          <T>
            Connect the bots you already use. They can make tasks, read threads and start work in
            Cue.
          </T>
        </Text>
        {target === undefined ? (
          <Notice message={gt`Connect to an environment first.`} />
        ) : (
          <EnvironmentBots key={target.environmentId} target={target} />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentBots({ target }: { readonly target: SettingsTarget }) {
  const gt = useGT();
  const { environmentId } = target;
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const access = useEnvironmentQuery(
    canRead ? authEnvironment.accessChanges({ environmentId, input: null }) : null,
  );
  const bots =
    access.data?.type === "snapshot" ? connectedBots(access.data.payload.clientSessions) : [];
  const [setup, setSetup] = useState<McpApp | "other" | null>(null);
  return (
    <>
      {bots.length > 0 ? (
        <SettingsSection title={gt`Connected · ${{ count: bots.length }}`}>
          {bots.map((bot) => (
            <ConnectedRow key={bot.sessionId} environmentId={environmentId} bot={bot} />
          ))}
        </SettingsSection>
      ) : null}
      {access.error === null ? null : <Notice tone="danger" message={access.error} />}
      <View className="gap-2">
        <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
          <T>Connect a bot</T>
        </Text>
        <View className="-m-1 flex-row flex-wrap">
          {MCP_APPS.filter((app) => !app.hidden).map((app) => (
            <BotTile
              key={app.id}
              name={app.name}
              icon={<BotLogo app={app} />}
              connected={bots.some((bot) => bot.app === app)}
              onPress={() => setSetup(app)}
            />
          ))}
          <BotTile
            name={gt`Something else…`}
            icon={<LogoSlot symbol="plus" />}
            onPress={() => setSetup("other")}
          />
        </View>
      </View>
      {setup === null ? null : (
        <BotSetupSheet
          environmentId={environmentId}
          environmentLabel={target.label}
          hostedApproval={target.serverConfig.environment.capabilities.mcpHostedApproval === true}
          choice={setup}
          onClose={() => setSetup(null)}
        />
      )}
    </>
  );
}

function LogoSlot({ symbol }: { readonly symbol: "plus" | "cable.connector" }) {
  return (
    <View className="size-10 items-center justify-center rounded-xl bg-subtle">
      <SymbolView name={symbol} size={18} tintColorClassName="accent-icon-muted" />
    </View>
  );
}

function BotLogo({ app }: { readonly app: ConnectedBot["app"] }) {
  return app === null ? (
    <LogoSlot symbol="cable.connector" />
  ) : (
    <Image
      accessibilityIgnoresInvertColors
      source={BOT_LOGOS[app.id]}
      className="size-10 rounded-xl border-hairline border-border"
    />
  );
}

function ConnectedRow(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: ConnectedBot;
}) {
  const { bot, environmentId } = props;
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const canDisconnect = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const revoke = useAtomCommand(authEnvironment.revokeClient, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const active = botRecentlyActive(bot, now);
  const time = formatRelativeTimeLabel(
    DateTime.formatIso(bot.lastUsedAt ?? bot.connectedAt),
    m,
    now,
  );
  const disconnect = async () => {
    setBusy(true);
    const result = await revoke({ environmentId, input: { sessionId: bot.sessionId } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not disconnect ${{ bot: bot.name }}`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? undefined,
      );
    }
  };
  return (
    <View className="flex-row items-center gap-3 px-4 py-3">
      <BotLogo app={bot.app} />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text textRole="body" numberOfLines={1}>
          {bot.name}
        </Text>
        <View className="flex-row items-center gap-1">
          <ConnectionStatusDot state={active ? "connected" : "available"} pulse={false} size={6} />
          <Text textRole="footnote" className="text-foreground-muted">
            {bot.lastUsedAt === null ? gt`Connected · ${{ time }}` : gt`Active · ${{ time }}`}
          </Text>
        </View>
        <Text textRole="footnote" className="text-foreground-muted">
          {m(CONNECTED_BOT_ACCESS_LABELS[bot.access])}
        </Text>
      </View>
      {canDisconnect ? (
        <View>
          <Button
            label={gt`Disconnect`}
            accessibilityLabel={gt`Disconnect ${{ bot: bot.name }}`}
            size="compact"
            loading={busy}
            onPress={() =>
              void Dialog.confirm({
                title: gt`Disconnect ${{ bot: bot.name }}?`,
                message: gt`It loses access to Cue until you connect it again.`,
                confirmText: gt`Disconnect`,
                destructive: true,
                onConfirm: () => void disconnect(),
              })
            }
          />
        </View>
      ) : null}
    </View>
  );
}

function BotTile(props: {
  readonly name: string;
  readonly icon: ReactNode;
  readonly connected?: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    <View className="w-1/3 p-1">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.connected ? gt`${{ bot: props.name }}, connected` : props.name}
        onPress={props.onPress}
        className="items-center gap-2 rounded-2xl bg-grouped-card px-1.5 pt-4 pb-3 active:opacity-70"
      >
        {props.icon}
        <Text textRole="caption" numberOfLines={1} className="font-t3-medium">
          {props.name}
        </Text>
        {props.connected ? (
          <View className="absolute top-2 right-2">
            <ConnectionStatusDot state="connected" pulse={false} size={7} />
          </View>
        ) : null}
      </Pressable>
    </View>
  );
}
