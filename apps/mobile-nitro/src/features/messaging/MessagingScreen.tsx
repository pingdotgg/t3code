import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import {
  messagingSections,
  otherPeople,
  type MessagingConversationRow,
  type MessagingSectionId,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, type Msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { teamRelayEnvironment, useMessagingEnvironmentId } from "./messagingState.ts";

const SECTION_TITLES: Record<MessagingSectionId, string | Msg> = {
  channels: msg({ context: "Messaging list section" })`Channels`,
  dms: msg({ context: "Messaging list section, direct messages" })`Direct messages`,
  threads: msg({
    context: "Messaging list section, coding threads shared with this person",
  })`Shared threads`,
  confidential: msg({ context: "Messaging list section, end-to-end encrypted DMs" })`Confidential`,
};

/** apps/mobile's Messaging tab: every channel, DM and shared thread on this server's relay. */
export function MessagingScreen() {
  const m = useMessages();
  const environmentId = useMessagingEnvironmentId();
  return (
    <>
      <NavigationBar title={{ text: m(msg({ context: "navigation tab" })`Messaging`) }} />
      {environmentId === null ? (
        <ScrollPage paddingTop={24} paddingHorizontal={16}>
          <ListMessage
            icon="bubble.left.and.bubble.right"
            key="unset"
            title={m(msg("Messaging isn't set up here"))}
            detail={m(
              msg(
                "Connect to a computer running The Hub that has Messaging turned on. Its relay is set in Settings → Messaging on that computer.",
              ),
            )}
          />
        </ScrollPage>
      ) : (
        <ConversationList environmentId={environmentId} />
      )}
    </>
  );
}

function ConversationList(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const overviewResult = useAtomValue(
    teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
  );
  const liveResult = useAtomValue(
    teamRelayEnvironment.chatLive({ environmentId, input: { conversation: null } }),
  );
  const [picking, setPicking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const overview = AsyncResult.getOrElse(overviewResult, () => null);
  const pings = AsyncResult.getOrElse(liveResult, () => null)?.pings;
  const open = (conversationKey: string) =>
    navigation.navigate("MessagingConversation", { environmentId, conversationKey });

  if (overview === null) {
    return overviewResult._tag === "Failure" ? (
      <ScrollPage paddingTop={24} paddingHorizontal={16}>
        <ListMessage
          icon="bubble.left.and.bubble.right"
          key="error"
          title={m(msg("Messaging is unavailable"))}
          detail={formatQueryError(overviewResult.cause, m)}
        />
      </ScrollPage>
    ) : null;
  }

  const startDm = async (pubkey: string) => {
    setFailure(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      teamRelayEnvironment.chatAction,
      { environmentId, input: { _tag: "startDm", people: [pubkey] } },
      { reportFailure: false },
    );
    if (result._tag === "Success" && result.value.groupId !== undefined) {
      setPicking(false);
      open(`g:${result.value.groupId}`);
    } else if (result._tag === "Failure") {
      setFailure(
        teamRelayFailure(Cause.squash(result.cause)) ?? m(msg("Couldn't start the conversation.")),
      );
    }
  };

  const sections = messagingSections(overview, pings);
  return (
    <ScrollPage gap={20} paddingTop={12} paddingBottom={96} paddingHorizontal={16}>
      <Button
        key="new"
        compact
        label={picking ? m(msg("Cancel")) : m(msg("New message"))}
        onPress={() => setPicking((value) => !value)}
      />
      {failure === null ? null : (
        <Text key="failure" fontSize={14} color={theme.danger} numberOfLines={0}>
          {failure}
        </Text>
      )}
      {picking ? (
        <GroupedSection key="people" title={m(msg("Send to"))}>
          {otherPeople(overview).map((person) => (
            <GroupedRow
              key={person.pubkey}
              title={person.displayName}
              {...(person.bot
                ? { subtitle: m(msg({ context: "label after a bot's name" })`bot`) }
                : {})}
              onPress={() => void startDm(person.pubkey)}
            />
          ))}
        </GroupedSection>
      ) : null}
      {sections.length === 0 ? (
        <ListMessage
          icon="bubble.left.and.bubble.right"
          key="empty"
          title={m(msg("No conversations yet"))}
          detail={m(msg("Channels you join and messages people send you show up here."))}
        />
      ) : (
        sections.map((section) => (
          <GroupedSection key={section.id} title={m(SECTION_TITLES[section.id])}>
            {section.rows.map((row) => (
              <ConversationRow key={row.key} row={row} onOpen={() => open(row.key)} />
            ))}
          </GroupedSection>
        ))
      )}
    </ScrollPage>
  );
}

function ConversationRow(props: {
  readonly row: MessagingConversationRow;
  readonly onOpen: () => void;
}) {
  const { row } = props;
  const m = useMessages();
  const prefix = row.kind === "public" || row.kind === "private" ? "# " : "";
  const detail =
    row.mentionCount > 0
      ? `@${row.mentionCount}`
      : row.unreadCount > 0
        ? String(row.unreadCount)
        : undefined;
  return (
    <GroupedRow
      title={`${prefix}${row.title}`}
      {...(row.joined
        ? {}
        : {
            subtitle: m(msg({ context: "public channel this person hasn't joined" })`Not joined`),
          })}
      {...(detail === undefined ? {} : { detail })}
      chevron
      onPress={props.onOpen}
    />
  );
}
