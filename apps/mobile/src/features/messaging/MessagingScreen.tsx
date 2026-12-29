import {
  pingInbox,
  pingRecipients,
  type PingRecipient,
  type PingRow,
  type MessagingSectionId,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { usePresenceClock, PRESENCE_DOT_CLASS } from "./MessagingConversationHeader";
import { usePlacesButton } from "../layout/workspace/PlacesButton";
import { useWorkspaceTabControls } from "../layout/workspace/WorkspaceTabsContext";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation, StackActions, type StaticScreenProps } from "@react-navigation/native";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { Image, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text, AppTextInput, PLAIN_INPUT_CLASS_NAME } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { Notice } from "../../components/ui/Notice";
import { ScreenEmptyState } from "../../components/ui/ScreenEmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { TruSphereSignInButton } from "../cloud/TruSphereSignInButton";
import { useCloudAccount } from "../cloud/useCloudAccount";
import { openAccount } from "../layout/account-presentation";
import { flipSavedMessage, useMessagingPrefs } from "./messagingPrefsStore";
import { chatFailure, teamRelayEnvironment, useMessagingEnvironmentId } from "./messagingState";

const SECTION_TITLES: Record<MessagingSectionId | "pinned", string | Msg> = {
  pinned: msg("Pinned"),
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
  const leading = usePlacesButton();
  if (environmentId === null) {
    return (
      <>
        <AppBar title={gt`Ping`} leading={leading} />
        <MessagingEmpty />
      </>
    );
  }
  return <ConversationList environmentId={environmentId} />;
}

function MessagingEmpty() {
  const { mode, isSignedIn } = useCloudAccount();
  const gt = useGT();
  if (mode === "team-relay" && !isSignedIn) {
    return (
      <ScreenEmptyState
        title={gt`Sign in to see your messages`}
        detail={gt`Sign in with TruSphere to view your channels, direct messages, and mentions.`}
        action={<TruSphereSignInButton onPress={openAccount} />}
      />
    );
  }
  return (
    <ScreenEmptyState
      title={gt`Ping isn't set up here`}
      detail={gt`Connect to a computer running The Hub that has Ping turned on. Its relay is set in Settings → Ping on that computer.`}
    />
  );
}

function ConversationList(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const gt = useGT();
  const m = useMessages();
  const leading = usePlacesButton();
  const now = usePresenceClock();
  const [query, setQuery] = useState("");
  const clearance = useWorkspaceTabControls()?.bottomClearance ?? 0;
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const prefs = useMessagingPrefs();
  const overview = useEnvironmentQuery(
    teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
  );
  const live = useEnvironmentQuery(
    teamRelayEnvironment.chatLive({ environmentId, input: { conversation: null } }),
  );
  const open = (conversationKey: string) =>
    navigation.navigate("MessagingConversation", { environmentId, conversationKey });

  if (overview.data === null) {
    return (
      <>
        <AppBar title={gt`Ping`} leading={leading} />
        {overview.error === null ? null : (
          <ScreenEmptyState title={gt`Ping is unavailable`} detail={overview.error} />
        )}
      </>
    );
  }
  const data = overview.data;
  const sections = pingInbox(data, live.data, now, prefs, query, gt`You`, gt`Attachment`);
  return (
    <>
      <AppBar
        leading={leading}
        title={gt`Ping`}
        search={{ value: query, onChangeText: setQuery, placeholder: gt`Search conversations` }}
        actions={[
          {
            icon: "square.and.pencil",
            accessibilityLabel: gt`New message`,
            onPress: () => navigation.navigate("NewMessage", { environmentId }),
          },
        ]}
      />
      <ScreenScrollView
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, clearance) + 16 }}
      >
        {sections.length === 0 && query.trim() ? (
          <EmptyState
            variant="plain"
            title={gt`No conversations found`}
            detail={gt`Try another name or message.`}
          />
        ) : sections.length === 0 ? (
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
                {section.unread ? " · " + section.unread : ""}
              </Text>
              {section.rows.map((row) => (
                <ConversationRow key={row.key} row={row} onOpen={() => open(row.key)} />
              ))}
            </View>
          ))
        )}
        {query.trim() || prefs.savedMessages.length === 0 ? null : (
          <View className="pb-2">
            <Text className="px-5 pb-1 pt-3 text-xs uppercase text-foreground-muted">
              {gt({ context: "Messaging list section, messages this person saved" })`Saved`}
            </Text>
            {prefs.savedMessages.map((saved) => (
              <View
                key={saved.messageId}
                className="flex-row items-center gap-3 border-b border-border-subtle px-5 py-3"
              >
                <Pressable
                  accessibilityRole="button"
                  className="min-w-0 flex-1 active:opacity-70"
                  onPress={() => open(saved.conversationKey)}
                >
                  <Text className="font-t3-medium text-sm text-foreground">{saved.author}</Text>
                  <Text numberOfLines={2} className="text-sm text-foreground-muted">
                    {saved.excerpt || gt`Open the conversation`}
                  </Text>
                </Pressable>
                <Button
                  label={gt`Remove`}
                  tone="text"
                  size="compact"
                  onPress={() => void flipSavedMessage(saved)}
                />
              </View>
            ))}
          </View>
        )}
      </ScreenScrollView>
    </>
  );
}

const COLORS = [
  "bg-primary",
  "bg-teal-700",
  "bg-violet-700",
  "bg-orange-700",
  "bg-indigo-600",
  "bg-cyan-700",
];

function PingAvatar({
  avatar,
  channel,
}: {
  readonly avatar: PingRow["avatar"];
  readonly channel: boolean;
}) {
  const [failed, setFailed] = useState<string>();
  return (
    <View
      className={cn(
        "size-11 items-center justify-center rounded-full",
        channel ? "bg-grouped-card" : COLORS[avatar.color % COLORS.length],
      )}
    >
      {channel ? (
        <Text className="text-xl text-foreground-secondary">#</Text>
      ) : avatar.bot ? (
        <SymbolView name="robot" size={23} tintColorClassName="accent-primary-foreground" />
      ) : avatar.picture && avatar.picture !== failed ? (
        <Image
          source={{ uri: avatar.picture }}
          className="size-11 rounded-full"
          onError={() => setFailed(avatar.picture)}
        />
      ) : (
        <Text
          numberOfLines={1}
          maxFontSizeMultiplier={1.3}
          className="font-t3-bold text-sm text-primary-foreground"
        >
          {avatar.initials}
        </Text>
      )}
      {avatar.online ? (
        <View
          className={cn(
            "absolute bottom-0 right-0 size-3 rounded-full border-2 border-screen",
            PRESENCE_DOT_CLASS.online,
          )}
        />
      ) : null}
    </View>
  );
}

function ConversationRow({ row, onOpen }: { readonly row: PingRow; readonly onOpen: () => void }) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      className={cn(
        "flex-row items-center gap-3 px-4 active:bg-row-hover",
        (row.muted || row.archived) && "opacity-60",
      )}
      onPress={onOpen}
    >
      <PingAvatar avatar={row.avatar} channel={row.section === "channels"} />
      <View className="min-w-0 flex-1 flex-row items-center gap-2 border-b border-border-subtle py-3">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text
            className={cn(
              "text-base text-foreground",
              row.badge ? "font-t3-bold" : "font-t3-medium",
            )}
          >
            {row.title}
            {row.muted ? " · " + gt`Muted` : ""}
            {row.joined ? "" : " · " + gt`Not joined`}
          </Text>
          {row.preview ? (
            <Text
              numberOfLines={1}
              className={cn("text-sm", row.badge ? "text-foreground" : "text-foreground-secondary")}
            >
              {row.preview}
            </Text>
          ) : null}
        </View>
        <View className="items-end gap-1">
          {row.lastActivityAt > 0 ? (
            <Text
              className={cn("text-xs", row.badge ? "text-primary-text" : "text-foreground-muted")}
            >
              <RelativeTime timestamp={new Date(row.lastActivityAt * 1000).toISOString()} />
            </Text>
          ) : null}
          {row.badge ? (
            <View
              className={cn(
                "min-w-5 items-center rounded-full px-1.5 py-0.5",
                row.mentionCount ? "bg-danger-foreground" : "bg-primary",
              )}
            >
              <Text
                className={cn(
                  "font-t3-bold text-xs",
                  row.mentionCount ? "text-danger" : "text-primary-foreground",
                )}
              >
                {row.badge}
              </Text>
            </View>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

export function NewMessageScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const now = usePresenceClock();
  const [query, setQuery] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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
  const groups = overview.data ? pingRecipients(overview.data, live.data, now, query) : [];
  const titles = {
    frequent: gt`Frequent`,
    people: gt`People`,
    channels: gt`Channels`,
    bots: gt`Bots`,
  };
  const labels = { own: gt`your bot`, team: gt`team bot`, bot: gt`bot` };
  const choose = async (row: PingRecipient) => {
    if (busy) return;
    let conversationKey = row.key;
    if (row.kind === "person") {
      setFailure(null);
      setBusy(true);
      const result = await act({ environmentId, input: { _tag: "startDm", people: [row.key] } });
      setBusy(false);
      if (result._tag !== "Success" || result.value.groupId === undefined) {
        setFailure(chatFailure(result, gt`Couldn't start the conversation.`));
        return;
      }
      conversationKey = "g:" + result.value.groupId;
    }
    if (navigation.isFocused())
      navigation.dispatch(
        StackActions.replace("MessagingConversation", {
          environmentId,
          conversationKey,
          focusComposer: true,
        }),
      );
  };
  const error = failure ?? overview.error;
  return (
    <>
      <AppBar title={gt`New message`} onBack={() => navigation.goBack()} />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: insets.bottom + 16 }}
      >
        <View className="flex-row items-center gap-3 border-b border-border-subtle px-4 py-3">
          <Text className="font-t3-medium text-base text-foreground-secondary">{gt`To`}</Text>
          <AppTextInput
            autoFocus
            autoCorrect={false}
            autoCapitalize="none"
            accessibilityLabel={gt`To`}
            placeholder={gt`Type a name, channel, or bot`}
            value={query}
            onChangeText={setQuery}
            className={cn(PLAIN_INPUT_CLASS_NAME, "min-h-10 flex-1")}
          />
        </View>
        {error ? <Notice tone="danger" message={error} /> : null}
        {groups.map((group) => (
          <View key={group.id}>
            <Text className="px-4 pb-1 pt-4 text-xs uppercase text-foreground-muted">
              {titles[group.id]}
            </Text>
            {group.rows.map((row) => (
              <Pressable
                key={row.key}
                accessibilityRole="button"
                disabled={busy}
                onPress={() => void choose(row)}
                className="flex-row items-center gap-3 px-4 py-2 active:bg-row-hover"
              >
                <PingAvatar avatar={row.avatar} channel={row.kind === "channel"} />
                <Text className="flex-1 font-t3-medium text-base">
                  {row.title}
                  {row.botLabel ? (
                    <Text className="text-sm text-foreground-secondary">
                      {" · " + labels[row.botLabel]}
                    </Text>
                  ) : null}
                </Text>
                {row.avatar.online ? (
                  <Text className="text-xs text-foreground-muted">{gt`Online`}</Text>
                ) : null}
              </Pressable>
            ))}
          </View>
        ))}
        {overview.data && groups.length === 0 ? (
          <Text className="p-5 text-center text-foreground-muted">{gt`No matches`}</Text>
        ) : null}
      </ScreenScrollView>
    </>
  );
}
