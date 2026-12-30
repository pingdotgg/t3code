import { useState } from "react";
import * as Atom from "effect/reactivity/Atom";
import { environmentThreadShells } from "../../state/threads.ts";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { useAtomValue } from "@effect/atom-react";
import { botConversationStatus } from "@t3tools/client-runtime/state/bots";
import type { Bot } from "@t3tools/contracts/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { startMessagingDm } from "@t3tools/client-runtime/state/team-relay";
import { appAtomRegistry } from "../../state/registry.ts";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { formatQueryError } from "../../state/forge.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { PersonalSlackPromptBanner } from "../settings/PersonalSlackPromptBanner.tsx";
import {
  botDirectoryAtom,
  teamRelayEnvironment,
  connectedEnvironmentsAtom,
} from "../messaging/messagingState.ts";

export function BotsScreen() {
  const m = useMessages();
  const [query, setQuery] = useState("");
  const theme = useTheme();
  const directory = useAtomValue(botDirectoryAtom);
  const { own, team, empty } = directory.groups(query);
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const openTeam = async (pubkey: string) => {
    if (!directory.environmentId || busy) return;
    setBusy(true);
    setFailure(null);
    const result = await startMessagingDm(
      appAtomRegistry,
      teamRelayEnvironment,
      directory.environmentId,
      pubkey,
      m(msg("Couldn't start the conversation.")),
    );
    setBusy(false);
    if (!result.params) return setFailure(result.error);
    if (navigation.isFocused()) navigation.navigate("MessagingConversation", result.params);
  };
  const environments = useAtomValue(connectedEnvironmentsAtom);
  return (
    <>
      <NavigationBar
        search={{ placeholder: m(msg`Search bots`), onChange: setQuery }}
        title={{ text: m(msg({ context: "navigation tab" })`Bots`) }}
      />
      <ScrollPage gap={20} paddingTop={12} paddingBottom={96} paddingHorizontal={16}>
        {environments.length === 0 ? (
          <ListMessage
            key="none"
            icon="bolt.circle"
            title={m(msg("No environment connected"))}
            detail={m(msg("Connect an environment to see its bots."))}
          />
        ) : (
          <>
            {query.trim() ? null : <PersonalSlackPromptBanner />}
            {directory.lists.map(({ environmentId, result }) =>
              result._tag === "Failure" ? (
                <Text key={environmentId} fontSize={14} color={theme.danger} numberOfLines={0}>
                  {formatQueryError(result.cause, m)}
                </Text>
              ) : null,
            )}
            {own.map(({ environmentId, rows }) => (
              <GroupedSection
                key={environmentId}
                {...(environments.length > 1
                  ? {
                      title:
                        environments.find((env) => env.environmentId === environmentId)?.label ??
                        "",
                    }
                  : {})}
              >
                {rows.map((bot) => (
                  <BotRows key={bot.id} environmentId={environmentId} bot={bot} />
                ))}
              </GroupedSection>
            ))}
            {failure ? (
              <Text fontSize={14} color={theme.danger} numberOfLines={0}>
                {failure}
              </Text>
            ) : null}
            {team.length ? (
              <GroupedSection title={m(msg`Team bots`)}>
                {team.map((person) => (
                  <GroupedRow
                    key={person.pubkey}
                    icon="bolt.circle"
                    title={person.displayName}
                    subtitle={m(msg`Team bot`)}
                    chevron
                    onPress={() => void openTeam(person.pubkey)}
                  />
                ))}
              </GroupedSection>
            ) : null}
            {empty &&
            !directory.pending &&
            directory.lists.every((list) => list.result._tag === "Success") ? (
              <ListMessage
                icon="bolt.circle"
                title={query.trim() ? m(msg`No matching bots`) : m(msg("No bots yet"))}
                detail={
                  query.trim()
                    ? m(msg`Try a different name.`)
                    : m(
                        msg(
                          "Make a bot on your computer under Bots. It shows up here to chat with and control.",
                        ),
                      )
                }
              />
            ) : null}
          </>
        )}
      </ScrollPage>
    </>
  );
}

function BotRows(props: { readonly environmentId: EnvironmentId; readonly bot: Bot }) {
  const { bot, environmentId } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const threadId = bot.latestThreadId;
  const shell = useAtomValue(
    threadId ? environmentThreadShells.quietThreadShellAtom({ environmentId, threadId }) : noThread,
  );
  const status = botConversationStatus(bot, shell, m);
  const owner = bot.kind === "team" ? m(msg`Team bot`) : m(msg`Your bot`);
  return (
    <GroupedRow
      icon="bolt.circle"
      title={bot.name}
      subtitle={`${owner} · ${status.label}`}
      detail={status.waiting ? "●" : status.at ? formatRelativeTimeLabel(status.at, m) : ""}
      chevron
      onPress={() =>
        threadId
          ? navigation.navigate("Thread", {
              environmentId,
              threadId,
              title: bot.name,
              subtitle: status.label,
              botId: bot.id,
            })
          : navigation.navigate("BotDetail", { environmentId, botId: bot.id, page: "chat" })
      }
    />
  );
}
const noThread = Atom.make(null);
