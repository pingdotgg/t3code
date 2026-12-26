import {
  botRecentlyActive,
  type ConnectedBot,
  CONNECTED_BOT_ACCESS_LABELS,
  connectedBots,
  MCP_APPS,
} from "@t3tools/client-runtime/bot-apps";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessReadScope, AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Image, Text, View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { authEnvironment } from "../../state/auth.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";
import { Note, SettingsPage } from "../settings/controls.tsx";
import { SettingsFilterBar, useSettingsScopeFilter } from "../settings/EnvironmentPicker.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { BOT_LOGOS } from "./botLogos.ts";

const TILE_COLUMNS = 3;
const LOGO_LAYOUT = { width: 40, height: 40, overflow: "hidden" } as const;
const LOGO_STYLE = { cornerRadius: 10 } as const;

/** apps/mobile's Bots page: the outside bots connected to Cue over MCP, and connecting another. */
export function BotsScreen() {
  const m = useMessages();
  const { availableTargets, selectedTargets } = useSettingsScopeFilter();
  const target = selectedTargets[0] ?? availableTargets[0] ?? null;
  return (
    <SettingsPage>
      <SettingsFilterBar title={m(msg("Bots"))} />
      <Note>
        {m(
          msg(
            "Connect the bots you already use. They can make tasks, read threads and start work in Cue.",
          ),
        )}
      </Note>
      {target === null ? (
        <Note>{m(msg("Connect to an environment first."))}</Note>
      ) : (
        <EnvironmentBots key={target.environmentId} environmentId={target.environmentId} />
      )}
    </SettingsPage>
  );
}

function EnvironmentBots({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const access = useOptionalAtomValue(
    canRead ? authEnvironment.accessChanges({ environmentId, input: null }) : null,
  );
  const latest = access === null ? null : AsyncResult.getOrElse(access, () => null);
  const bots = latest?.type === "snapshot" ? connectedBots(latest.payload.clientSessions) : [];
  const tiles = [
    ...MCP_APPS.filter((app) => !app.hidden).map((app) => ({
      id: app.id,
      name: app.name,
      icon: <BotLogo app={app} />,
      connected: bots.some((bot) => bot.app === app),
    })),
    {
      id: "other" as const,
      name: m(msg("Something else…")),
      icon: <LogoSlot symbol="plus" />,
      connected: false,
    },
  ];
  const rows = Array.from({ length: Math.ceil(tiles.length / TILE_COLUMNS) }, (_, row) =>
    tiles.slice(row * TILE_COLUMNS, (row + 1) * TILE_COLUMNS),
  );
  return (
    <>
      {bots.length === 0 ? null : (
        <GroupedSection title={m(msg`Connected · ${{ count: bots.length }}`)}>
          {bots.map((bot) => (
            <ConnectedRow key={bot.sessionId} environmentId={environmentId} bot={bot} />
          ))}
        </GroupedSection>
      )}
      {access?._tag === "Failure" ? (
        <Note tone="danger">{m(msg("The environment request failed."))}</Note>
      ) : null}
      <View layout={{ gap: rem(0.5) }}>
        <Text
          fontSize={size("footnote")}
          fontWeight="medium"
          color={theme.muted}
          layout={{ paddingLeft: Platform.OS === "android" ? 16 : rem(0.5) }}
        >
          {m(msg("Connect a bot"))}
        </Text>
        {rows.map((row) => (
          <View key={row[0]?.id} layout={{ flexDirection: "row", gap: rem(0.5) }}>
            {Array.from({ length: TILE_COLUMNS }, (_, column) => {
              const tile = row[column];
              if (tile === undefined) return <View key={column} layout={{ flex: 1 }} />;
              return (
                <Pressable
                  key={tile.id}
                  onPress={() => navigation.navigate("BotSetup", { environmentId, app: tile.id })}
                  layout={{
                    flex: 1,
                    alignItems: "center",
                    gap: rem(0.5),
                    paddingTop: rem(1),
                    paddingBottom: rem(0.75),
                    paddingLeft: rem(0.375),
                    paddingRight: rem(0.375),
                  }}
                  style={{ background: theme.groupedCard, cornerRadius: 18 }}
                >
                  {tile.icon}
                  <Text
                    fontSize={size("caption")}
                    fontWeight="medium"
                    color={theme.foreground}
                    numberOfLines={1}
                    ellipsizeMode="tail"
                  >
                    {tile.name}
                  </Text>
                  {tile.connected ? (
                    <View layout={{ position: "absolute", top: 10, right: 10 }}>
                      <Dot color={theme.online} />
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>
    </>
  );
}

function Dot({ color }: { readonly color: string }) {
  return <View layout={{ width: 7, height: 7 }} style={{ background: color, cornerRadius: 3.5 }} />;
}

function LogoSlot({ symbol }: { readonly symbol: string }) {
  const theme = useTheme();
  return (
    <View
      layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
      style={{ background: theme.subtleStrong, cornerRadius: 10 }}
    >
      <Icon name={symbol} size={18} color={theme.secondary} />
    </View>
  );
}

function BotLogo({ app }: { readonly app: ConnectedBot["app"] }): ReactNode {
  return app === null ? (
    <LogoSlot symbol="cable.connector" />
  ) : (
    <Image image={BOT_LOGOS[app.id]} resizeMode="cover" layout={LOGO_LAYOUT} style={LOGO_STYLE} />
  );
}

function ConnectedRow(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: ConnectedBot;
}) {
  const { bot, environmentId } = props;
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const now = useNowMinuteMs();
  const canDisconnect = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const [busy, setBusy] = useState(false);
  const time = formatRelativeTimeLabel(
    DateTime.formatIso(bot.lastUsedAt ?? bot.connectedAt),
    m,
    now,
  );
  const disconnect = async () => {
    const confirmed = await confirmAlert({
      title: mNow(msg`Disconnect ${{ bot: bot.name }}?`),
      message: mNow(msg("It loses access to Cue until you connect it again.")),
      confirmTitle: mNow(msg("Disconnect")),
      destructive: true,
    });
    if (!confirmed) return;
    setBusy(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      authEnvironment.revokeClient,
      { environmentId, input: { sessionId: bot.sessionId } },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      void showAlert(
        mNow(msg`Could not disconnect ${{ bot: bot.name }}`),
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ?? "",
      );
    }
  };
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: rem(0.75),
        paddingLeft: rem(1),
        paddingRight: rem(1),
        paddingTop: rem(0.75),
        paddingBottom: rem(0.75),
      }}
    >
      <BotLogo app={bot.app} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={size("body")} color={theme.foreground} numberOfLines={1}>
          {bot.name}
        </Text>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Dot color={botRecentlyActive(bot, now) ? theme.online : theme.tertiary} />
          <Text fontSize={size("footnote")} color={theme.muted}>
            {bot.lastUsedAt === null
              ? m(msg`Connected · ${{ time }}`)
              : m(msg`Active · ${{ time }}`)}
          </Text>
        </View>
        <Text fontSize={size("footnote")} color={theme.muted}>
          {m(CONNECTED_BOT_ACCESS_LABELS[bot.access])}
        </Text>
      </View>
      {canDisconnect ? (
        <View>
          <Button
            label={m(msg("Disconnect"))}
            compact
            disabled={busy}
            onPress={() => void disconnect()}
          />
        </View>
      ) : null}
    </View>
  );
}
