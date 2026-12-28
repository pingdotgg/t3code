import { useAtomValue } from "@effect/atom-react";
import { botRunState } from "@t3tools/client-runtime/state/bots";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { Bot } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { ToggleRow } from "../settings/controls.tsx";
import { botsEnvironment, connectedEnvironmentsAtom } from "../messaging/messagingState.ts";

/** apps/mobile's Bots tab: each connected server's bots, with a switch to stop or start one. */
export function BotsScreen() {
  const m = useMessages();
  const environments = useAtomValue(connectedEnvironmentsAtom);
  return (
    <>
      <NavigationBar title={{ text: m(msg({ context: "navigation tab" })`Bots`) }} />
      <ScrollPage gap={20} paddingTop={12} paddingBottom={96} paddingHorizontal={16}>
        {environments.length === 0 ? (
          <ListMessage
            key="none"
            icon="bolt.circle"
            title={m(msg("No environment connected"))}
            detail={m(msg("Connect an environment to see its bots."))}
          />
        ) : (
          environments.map((environment) => (
            <EnvironmentBots
              key={environment.environmentId}
              environmentId={environment.environmentId}
              label={environments.length > 1 ? environment.label : undefined}
            />
          ))
        )}
      </ScrollPage>
    </>
  );
}

function EnvironmentBots(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | undefined;
}) {
  const m = useMessages();
  const theme = useTheme();
  const result = useAtomValue(
    botsEnvironment.list({ environmentId: props.environmentId, input: {} }),
  );
  const list = AsyncResult.getOrElse(result, () => null);
  if (list === null) {
    return result._tag === "Failure" ? (
      <Text fontSize={14} color={theme.danger} numberOfLines={0}>
        {formatQueryError(result.cause, m)}
      </Text>
    ) : null;
  }
  if (list.bots.length === 0) {
    return (
      <ListMessage
        icon="bolt.circle"
        title={m(msg("No bots yet"))}
        detail={m(
          msg("Make a bot on your computer under Bots. It shows up here to chat with and control."),
        )}
      />
    );
  }
  return (
    <GroupedSection {...(props.label === undefined ? {} : { title: props.label })}>
      {list.bots.map((bot) => (
        <BotRows key={bot.id} environmentId={props.environmentId} bot={bot} />
      ))}
    </GroupedSection>
  );
}

function BotRows(props: { readonly environmentId: EnvironmentId; readonly bot: Bot }) {
  const { bot, environmentId } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const on = botRunState(bot) === "on";
  return (
    <>
      <GroupedRow
        icon="bolt.circle"
        title={bot.name}
        subtitle={`${on ? m(msg("On")) : m(msg("Off"))} · ${
          bot.kind === "team" ? m(msg("Team bot")) : m(msg("Personal bot"))
        }`}
        chevron
        onPress={() => navigation.navigate("BotDetail", { environmentId, botId: bot.id })}
      />
      <ToggleRow
        title={on ? m(msg("Running")) : m(msg("Stopped"))}
        value={bot.enabled}
        onChange={(enabled) =>
          void runAtomCommand(
            appAtomRegistry,
            botsEnvironment.setEnabled,
            { environmentId, input: { id: bot.id, enabled } },
            { reportFailure: true },
          )
        }
      />
    </>
  );
}
