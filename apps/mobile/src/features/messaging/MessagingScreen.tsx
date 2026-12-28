import {
  messagingSections,
  otherPeople,
  type MessagingConversationRow,
  type MessagingSectionId,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { chatFailure, teamRelayEnvironment, useMessagingEnvironmentId } from "./messagingState";

const SECTION_TITLES: Record<MessagingSectionId, string | Msg> = {
  channels: msg({ context: "Messaging list section" })`Channels`,
  dms: msg({ context: "Messaging list section, direct messages" })`Direct messages`,
  threads: msg({
    context: "Messaging list section, coding threads shared with this person",
  })`Shared threads`,
  confidential: msg({ context: "Messaging list section, end-to-end encrypted DMs" })`Confidential`,
};

/** The Messaging tab: every channel, DM and shared thread on this server's relay. */
export function MessagingScreen() {
  const environmentId = useMessagingEnvironmentId();
  const gt = useGT();
  if (environmentId === null) {
    return (
      <EmptyState
        variant="plain"
        title={gt`Messaging isn't set up here`}
        detail={gt`Connect to a computer running The Hub that has Messaging turned on. Its relay is set in Settings → Messaging on that computer.`}
      />
    );
  }
  return <ConversationList environmentId={environmentId} />;
}

function ConversationList(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const overview = useEnvironmentQuery(
    teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
  );
  const live = useEnvironmentQuery(
    teamRelayEnvironment.chatLive({ environmentId, input: { conversation: null } }),
  );
  const act = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Messaging",
    reportFailure: false,
  });
  const [picking, setPicking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const open = (conversationKey: string) =>
    navigation.navigate("MessagingConversation", { environmentId, conversationKey });

  if (overview.data === null) {
    return overview.error === null ? null : (
      <EmptyState variant="plain" title={gt`Messaging is unavailable`} detail={overview.error} />
    );
  }
  const data = overview.data;
  const sections = messagingSections(data, live.data?.pings);
  const startDm = async (pubkey: string) => {
    setFailure(null);
    const result = await act({ environmentId, input: { _tag: "startDm", people: [pubkey] } });
    if (result._tag === "Success" && result.value.groupId !== undefined) {
      setPicking(false);
      open(`g:${result.value.groupId}`);
    } else {
      setFailure(chatFailure(result, gt`Couldn't start the conversation.`));
    }
  };

  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: insets.bottom + 96 }}
    >
      <View className="flex-row px-5 pb-2 pt-3">
        <Button
          label={picking ? gt`Cancel` : gt`New message`}
          icon={picking ? undefined : "square.and.pencil"}
          tone="secondary"
          size="compact"
          onPress={() => setPicking((value) => !value)}
        />
      </View>
      {failure === null ? null : <Notice tone="danger" message={failure} />}
      {picking ? (
        <View className="pb-3">
          <Text className="px-5 pb-1 text-xs uppercase text-foreground-muted">{gt`Send to`}</Text>
          {otherPeople(data).map((person) => (
            <Pressable
              key={person.pubkey}
              accessibilityRole="button"
              className="border-b border-border-subtle px-5 py-3 active:bg-subtle"
              onPress={() => void startDm(person.pubkey)}
            >
              <Text className="text-base text-foreground">
                {person.displayName}
                {person.bot ? ` · ${gt({ context: "label after a bot's name" })`bot`}` : ""}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {sections.length === 0 ? (
        <EmptyState
          variant="plain"
          title={gt`No conversations yet`}
          detail={gt`Channels you join and messages people send you show up here.`}
        />
      ) : (
        sections.map((section) => (
          <View key={section.id} className="pb-2">
            <Text className="px-5 pb-1 pt-3 text-xs uppercase text-foreground-muted">
              {m(SECTION_TITLES[section.id])}
            </Text>
            {section.rows.map((row) => (
              <ConversationRow key={row.key} row={row} onOpen={() => open(row.key)} />
            ))}
          </View>
        ))
      )}
    </ScreenScrollView>
  );
}

function ConversationRow(props: {
  readonly row: MessagingConversationRow;
  readonly onOpen: () => void;
}) {
  const { row } = props;
  const gt = useGT();
  const unread = row.unreadCount > 0;
  const prefix = row.kind === "public" || row.kind === "private" ? "# " : "";
  const badge =
    row.mentionCount > 0
      ? gt`${{ count: row.mentionCount }} mentions`
      : unread
        ? gt`${{ count: row.unreadCount }} unread`
        : null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={badge === null ? row.title : `${row.title}, ${badge}`}
      className="flex-row items-center gap-3 border-b border-border-subtle px-5 py-3 active:bg-subtle"
      onPress={props.onOpen}
    >
      <Text
        className={cn(
          "min-w-0 flex-1 text-base",
          unread ? "font-t3-bold text-foreground" : "text-foreground-secondary",
          row.archived && "text-foreground-muted",
        )}
        numberOfLines={1}
      >
        {prefix}
        {row.title}
        {row.joined
          ? ""
          : ` · ${gt({ context: "public channel this person hasn't joined" })`not joined`}`}
      </Text>
      {row.mentionCount > 0 || unread ? (
        <View
          className={cn(
            "min-w-6 items-center rounded-full px-2 py-0.5",
            row.mentionCount > 0 ? "bg-danger" : "bg-primary",
          )}
        >
          <Text className="font-t3-bold text-2xs text-white">
            {row.mentionCount > 0 ? `@${row.mentionCount}` : row.unreadCount}
          </Text>
        </View>
      ) : row.lastActivityAt > 0 ? (
        <Text className="text-xs text-foreground-muted">
          <RelativeTime timestamp={new Date(row.lastActivityAt * 1000).toISOString()} />
        </Text>
      ) : null}
    </Pressable>
  );
}
