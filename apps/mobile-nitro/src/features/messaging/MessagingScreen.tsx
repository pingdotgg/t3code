import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import {
  pingInbox,
  otherPeople,
  type PingRow,
  type MessagingSectionId,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { RelativeTimeText } from "../../ui/RelativeTimeText.tsx";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, type Msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";

import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { flipSavedMessage, useMessagingPrefs } from "./messagingPrefsStore.ts";
import { teamRelayEnvironment, useMessagingEnvironmentId } from "./messagingState.ts";

const SECTION_TITLES: Record<MessagingSectionId | "pinned", string | Msg> = {
  pinned: msg("Pinned"),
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
  const [query, setQuery] = useState("");
  const [picking, setPicking] = useState(false);
  return (
    <>
      <NavigationBar
        search={{ placeholder: m(msg("Search conversations")), onChange: setQuery }}
        actions={{
          items:
            environmentId === null
              ? []
              : [
                  {
                    id: "new",
                    title: picking ? m(msg("Cancel")) : m(msg("New message")),
                    systemImage: picking ? "xmark" : "square.and.pencil",
                  },
                ],
          onSelect: () => setPicking((value) => !value),
        }}
        title={{ text: m(msg({ context: "navigation tab" })`Ping`) }}
      />
      {environmentId === null ? (
        <ScrollPage paddingTop={24} paddingHorizontal={16}>
          <ListMessage
            icon="bubble.left.and.bubble.right"
            key="unset"
            title={m(msg("Ping isn't set up here"))}
            detail={m(
              msg(
                "Connect to a computer running The Hub that has Ping turned on. Its relay is set in Settings → Ping on that computer.",
              ),
            )}
          />
        </ScrollPage>
      ) : (
        <ConversationList
          environmentId={environmentId}
          query={query}
          picking={picking}
          close={() => setPicking(false)}
        />
      )}
    </>
  );
}

function ConversationList(props: {
  readonly environmentId: EnvironmentId;
  readonly picking: boolean;
  readonly query: string;
  readonly close: () => void;
}) {
  const { environmentId } = props;
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const prefs = useMessagingPrefs();
  const overviewResult = useAtomValue(
    teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
  );
  const liveResult = useAtomValue(
    teamRelayEnvironment.chatLive({ environmentId, input: { conversation: null } }),
  );
  const { picking, query } = props;
  const now = useSecondClock(true, (ms) => Math.floor(ms / 30000) * 30000);
  const [failure, setFailure] = useState<string | null>(null);
  const overview = AsyncResult.getOrElse(overviewResult, () => null);
  const live = AsyncResult.getOrElse(liveResult, () => null);
  const open = (conversationKey: string) =>
    navigation.navigate("MessagingConversation", { environmentId, conversationKey });

  if (overview === null) {
    return overviewResult._tag === "Failure" ? (
      <ScrollPage paddingTop={24} paddingHorizontal={16}>
        <ListMessage
          icon="bubble.left.and.bubble.right"
          key="error"
          title={m(msg("Ping is unavailable"))}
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
      props.close();
      open(`g:${result.value.groupId}`);
    } else if (result._tag === "Failure") {
      setFailure(
        teamRelayFailure(Cause.squash(result.cause)) ?? m(msg("Couldn't start the conversation.")),
      );
    }
  };

  const sections = pingInbox(
    overview,
    live,
    now,
    prefs,
    query,
    m(msg("You")),
    m(msg("Attachment")),
  );
  return (
    <ScrollPage gap={20} paddingTop={12} paddingBottom={16} paddingHorizontal={16}>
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
      {sections.length === 0 && query.trim() ? (
        <Text color={theme.muted} fontSize={15}>
          {m(msg("No conversations found"))}
        </Text>
      ) : sections.length === 0 ? (
        <ListMessage
          icon="bubble.left.and.bubble.right"
          key="empty"
          title={m(msg("No conversations yet"))}
          detail={m(msg("Channels you join and messages people send you show up here."))}
        />
      ) : (
        sections.map((section) => (
          <GroupedSection
            key={section.id}
            title={m(SECTION_TITLES[section.id]) + (section.unread ? " · " + section.unread : "")}
          >
            {section.rows.map((row) => (
              <ConversationRow key={row.key} row={row} onOpen={() => open(row.key)} />
            ))}
          </GroupedSection>
        ))
      )}
      {query.trim() || prefs.savedMessages.length === 0 ? null : (
        <GroupedSection
          title={m(msg({ context: "Messaging list section, messages this person saved" })`Saved`)}
        >
          {prefs.savedMessages.map((saved) => (
            <ContextMenu
              key={saved.messageId}
              items={[{ id: "remove", title: m(msg("Remove from saved")) }]}
              onSelect={() => void flipSavedMessage(saved)}
            >
              <GroupedRow
                title={saved.author}
                subtitle={saved.excerpt || m(msg("Open the conversation"))}
                onPress={() => open(saved.conversationKey)}
              />
            </ContextMenu>
          ))}
        </GroupedSection>
      )}
    </ScrollPage>
  );
}

function PingAvatar({
  avatar,
  channel,
}: {
  readonly avatar: PingRow["avatar"];
  readonly channel: boolean;
}) {
  const theme = useTheme();
  const colors = [theme.primary, "#0f766e", "#6d28d9", "#c2410c"];
  return (
    <View
      layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
      style={{
        background: channel ? theme.subtle : colors[avatar.color % colors.length]!,
        cornerRadius: 20,
      }}
    >
      {channel ? (
        <Text fontSize={19} color={theme.muted}>
          #
        </Text>
      ) : avatar.bot ? (
        <Icon name="cpu" size={20} color={theme.primaryForeground} />
      ) : avatar.picture ? (
        <RemoteImage url={avatar.picture} size={40} />
      ) : (
        <Text fontSize={14} color={theme.primaryForeground}>
          {avatar.initials}
        </Text>
      )}
      {avatar.online ? (
        <View
          layout={{ position: "absolute", right: 0, bottom: 0, width: 10, height: 10 }}
          style={{ background: "#10b981", cornerRadius: 5 }}
        />
      ) : null}
    </View>
  );
}

function ConversationRow({ row, onOpen }: { readonly row: PingRow; readonly onOpen: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <Pressable
      onPress={onOpen}
      layout={{ flexDirection: "row", alignItems: "center", padding: 12, gap: 10 }}
      style={{ opacity: row.muted || row.archived ? 0.6 : 1 }}
    >
      <PingAvatar avatar={row.avatar} channel={row.section === "channels"} />
      <View layout={{ flex: 1, gap: 3 }}>
        <Text
          fontSize={16}
          fontWeight={row.badge ? "bold" : "medium"}
          numberOfLines={0}
          color={theme.foreground}
        >
          {row.title + (row.joined ? "" : " · " + m(msg("Not joined")))}
        </Text>
        {row.preview ? (
          <Text numberOfLines={1} fontSize={14} color={theme.muted}>
            {row.preview}
          </Text>
        ) : null}
      </View>
      <View layout={{ alignItems: "flex-end", gap: 4 }}>
        {row.lastActivityAt ? (
          <RelativeTimeText
            timestamp={new Date(row.lastActivityAt * 1000).toISOString()}
            fontSize={12}
            color={theme.muted}
          />
        ) : null}
        {row.badge ? (
          <View
            layout={{ paddingHorizontal: 6, paddingVertical: 2 }}
            style={{
              background: row.mentionCount ? theme.danger : theme.primary,
              cornerRadius: 12,
            }}
          >
            <Text
              fontSize={12}
              color={row.mentionCount ? theme.dangerBackground : theme.primaryForeground}
            >
              {row.badge}
            </Text>
          </View>
        ) : null}
      </View>
    </Pressable>
  );
}
