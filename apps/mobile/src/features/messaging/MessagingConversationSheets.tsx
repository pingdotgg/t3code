import type { TeamRelayLiveState } from "@t3tools/client-runtime/state/team-relay";
import {
  displayName,
  messagingConversationLevel,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import {
  forwardDestinations,
  quoteExcerpt,
  type ForwardDestination,
  type MessagingConversationPrefs,
  type ReminderPreset,
} from "@t3tools/client-runtime/state/team-relay-messaging-actions";
import { personPresence } from "@t3tools/client-runtime/state/team-relay-presence";
import type { MessagingConversationNotify } from "@t3tools/contracts/settings";
import type {
  TeamRelayChatChannel,
  TeamRelayChatMessage,
  TeamRelayChatOverview,
  TeamRelayChatSearchHit,
} from "@t3tools/contracts/teamRelayChat";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { NativeSwitch } from "../../components/ui/NativeSwitch";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import { PRESENCE_DOT_CLASS } from "./MessagingConversationHeader";

const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "👀", "✅"] as const;

export function ConversationSettingsSheet(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly conversationKey: string;
  readonly kind: TeamRelayChatChannel["kind"] | "confidential";
  readonly channel: TeamRelayChatChannel | undefined;
  readonly overview: TeamRelayChatOverview;
  readonly live: TeamRelayLiveState | null;
  readonly presenceNow: number;
  readonly prefs: MessagingConversationPrefs;
  readonly onToggleMute: () => void;
  readonly onTogglePin: () => void;
  readonly onChooseNotify: (level: MessagingConversationNotify) => void;
  readonly onSearch: (query: string) => Promise<ReadonlyArray<TeamRelayChatSearchHit>>;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [hits, setHits] = useState<ReadonlyArray<TeamRelayChatSearchHit> | null>(null);

  if (!props.open) return null;

  const level = messagingConversationLevel({
    key: props.conversationKey,
    kind: props.kind,
    global: "dms-and-mentions",
    overrides: props.prefs.notifyOverrides,
  });
  const muted = level === "nothing";
  const pinned = props.prefs.pinnedConversations.includes(props.conversationKey);
  const showMembers =
    props.channel !== undefined &&
    props.channel.kind !== "t3_thread" &&
    (props.channel.kind !== "dm" || props.channel.members.length > 2);

  const runSearch = async () => {
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      setHits(null);
      return;
    }
    setSearching(true);
    const results = await props.onSearch(trimmed);
    setSearching(false);
    setHits(results);
  };

  const notifyChoices: ReadonlyArray<{
    readonly id: MessagingConversationNotify;
    readonly label: string;
  }> = [
    { id: "all", label: gt`All new messages` },
    { id: "mentions", label: gt`Mentions and replies` },
    { id: "nothing", label: gt`Nothing (muted)` },
  ];

  return (
    <Sheet open={props.open} title={props.title} onClose={props.onClose}>
      <SheetScrollView contentContainerClassName="gap-5 px-5 pb-8 pt-2">
        <View className="gap-2">
          <View className="flex-row items-center justify-between py-1">
            <View className="min-w-0 flex-1 pr-3">
              <Text className="font-t3-medium text-base text-foreground">{gt`Mute`}</Text>
              <Text className="text-xs text-foreground-muted">
                {gt`Silence notifications from this conversation on this phone.`}
              </Text>
            </View>
            <NativeSwitch
              accessibilityLabel={gt`Mute conversation`}
              value={muted}
              onValueChange={props.onToggleMute}
            />
          </View>

          <View className="flex-row items-center justify-between py-1">
            <View className="min-w-0 flex-1 pr-3">
              <Text className="font-t3-medium text-base text-foreground">
                {gt`Pin conversation`}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {gt`Keep this conversation at the top of your Ping list.`}
              </Text>
            </View>
            <NativeSwitch
              accessibilityLabel={gt`Pin conversation`}
              value={pinned}
              onValueChange={props.onTogglePin}
            />
          </View>
        </View>

        <View className="gap-2">
          <Text className="text-xs uppercase text-foreground-muted">{gt`Notifications`}</Text>
          <View className="gap-1.5">
            {notifyChoices.map((choice) => {
              const active = level === choice.id;
              return (
                <Pressable
                  key={choice.id}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: active }}
                  onPress={() => props.onChooseNotify(choice.id)}
                  className={cn(
                    "flex-row items-center justify-between rounded-xl border px-3.5 py-2.5 active:opacity-70",
                    active ? "border-primary bg-primary/10" : "border-border-subtle",
                  )}
                >
                  <Text className="text-sm text-foreground">{choice.label}</Text>
                  {active ? <Text className="font-t3-bold text-sm text-primary">✓</Text> : null}
                </Pressable>
              );
            })}
          </View>
        </View>

        <View className="gap-2">
          <Text className="text-xs uppercase text-foreground-muted">
            {gt`Search in conversation`}
          </Text>
          <View className="flex-row items-center gap-2">
            <TextInput
              accessibilityLabel={gt`Search messages`}
              className="min-h-10 flex-1 rounded-xl border border-border-subtle px-3 py-2 text-sm text-foreground"
              placeholder={gt`Search messages…`}
              returnKeyType="search"
              value={query}
              onChangeText={setQuery}
              onSubmitEditing={() => void runSearch()}
            />
            <Button
              label={gt`Search`}
              size="compact"
              loading={searching}
              disabled={query.trim().length === 0}
              onPress={() => void runSearch()}
            />
          </View>
          {hits === null ? null : hits.length === 0 ? (
            <Text className="text-xs text-foreground-muted">{gt`No matching messages.`}</Text>
          ) : (
            <View className="gap-2 pt-1">
              {hits.slice(0, 20).map((hit) => (
                <View
                  key={hit.message.id}
                  className="gap-0.5 rounded-xl border border-border-subtle px-3 py-2"
                >
                  <View className="flex-row items-baseline justify-between gap-2">
                    <Text className="font-t3-semibold text-xs text-foreground">
                      {displayName(hit.message.author, props.overview.people)}
                    </Text>
                    <Text className="text-xs text-foreground-muted">
                      <RelativeTime
                        timestamp={new Date(hit.message.createdAt * 1000).toISOString()}
                      />
                    </Text>
                  </View>
                  <Text numberOfLines={3} className="text-sm text-foreground-secondary">
                    {hit.message.content}
                  </Text>
                </View>
              ))}
            </View>
          )}
        </View>

        {showMembers && props.channel !== undefined ? (
          <View className="gap-2">
            <Text className="text-xs uppercase text-foreground-muted">
              {gt`Members (${{ count: props.channel.members.length }})`}
            </Text>
            <View className="gap-1.5">
              {props.channel.members.map((pubkey) => {
                const person = props.overview.people.find((p) => p.pubkey === pubkey);
                const status = personPresence(
                  pubkey,
                  props.overview.people,
                  props.live?.presence,
                  props.presenceNow,
                );
                const dot = PRESENCE_DOT_CLASS[status];
                return (
                  <View
                    key={pubkey}
                    className="flex-row items-center justify-between rounded-xl border border-border-subtle px-3 py-2"
                  >
                    <View className="flex-row items-center gap-2.5">
                      <View
                        className={cn(
                          "h-2.5 w-2.5 rounded-full",
                          dot ?? "border border-border-subtle bg-transparent",
                        )}
                      />
                      <Text className="text-sm text-foreground">
                        {displayName(pubkey, props.overview.people)}
                      </Text>
                    </View>
                    {person?.bot ? (
                      <Text className="rounded-md bg-subtle px-1.5 py-0.5 text-xs text-foreground-muted">
                        {gt`Bot`}
                      </Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}

export function MessageActionSheet(props: {
  readonly message: TeamRelayChatMessage | null;
  readonly onClose: () => void;
  readonly overview: TeamRelayChatOverview;
  readonly canReact: boolean;
  readonly canThread: boolean;
  readonly canForward: boolean;
  readonly isSaved: boolean;
  readonly readOnly: boolean;
  readonly onReact: (emoji: string) => void;
  readonly onQuoteReply: () => void;
  readonly onReplyInThread: () => void;
  readonly onForward: () => void;
  readonly onCopyText: () => void;
  readonly onCopyLink: () => void;
  readonly onToggleSave: () => void;
  readonly onRemind: (preset: ReminderPreset) => void;
  readonly onMarkUnread: () => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const [showRemind, setShowRemind] = useState(false);

  if (props.message === null) return null;
  const mine = props.message.author === props.overview.me;
  const author = displayName(props.message.author, props.overview.people);
  const closeAnd = (fn: () => void) => () => {
    setShowRemind(false);
    props.onClose();
    fn();
  };

  return (
    <Sheet
      open
      title={author}
      onClose={() => {
        setShowRemind(false);
        props.onClose();
      }}
    >
      <SheetScrollView contentContainerClassName="gap-3 px-5 pb-8 pt-1">
        {props.message.content.trim().length > 0 ? (
          <Text numberOfLines={2} className="text-xs text-foreground-muted">
            {quoteExcerpt(props.message.content)}
          </Text>
        ) : null}

        {props.canReact && !props.readOnly ? (
          <View className="flex-row flex-wrap gap-2 py-1">
            {QUICK_REACTIONS.map((emoji) => (
              <Pressable
                key={emoji}
                accessibilityRole="button"
                accessibilityLabel={gt`React with ${{ emoji }}`}
                onPress={closeAnd(() => props.onReact(emoji))}
                className="min-h-10 min-w-10 items-center justify-center rounded-full border border-border-subtle px-2.5 py-1 active:bg-subtle"
              >
                <Text className="text-lg">{emoji}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        <View className="gap-1">
          {!props.readOnly ? (
            <ActionRow label={gt`Reply`} onPress={closeAnd(props.onQuoteReply)} />
          ) : null}
          {props.canThread && !props.readOnly ? (
            <ActionRow label={gt`Reply in thread`} onPress={closeAnd(props.onReplyInThread)} />
          ) : null}
          {props.canForward ? (
            <ActionRow label={gt`Forward`} onPress={closeAnd(props.onForward)} />
          ) : null}
          {props.message.content.trim().length > 0 ? (
            <ActionRow label={gt`Copy text`} onPress={closeAnd(props.onCopyText)} />
          ) : null}
          <ActionRow label={gt`Copy link`} onPress={closeAnd(props.onCopyLink)} />
          <ActionRow
            label={props.isSaved ? gt`Remove from saved` : gt`Save message`}
            onPress={closeAnd(props.onToggleSave)}
          />
          <ActionRow
            label={showRemind ? gt`Hide reminder times` : gt`Remind me`}
            onPress={() => setShowRemind((current) => !current)}
          />
          {showRemind ? (
            <View className="flex-row flex-wrap gap-2 py-1 pl-3">
              <Button
                label={gt`In 30 minutes`}
                tone="secondary"
                size="compact"
                onPress={closeAnd(() => props.onRemind("30m"))}
              />
              <Button
                label={gt`In 1 hour`}
                tone="secondary"
                size="compact"
                onPress={closeAnd(() => props.onRemind("1h"))}
              />
              <Button
                label={gt`Tomorrow morning`}
                tone="secondary"
                size="compact"
                onPress={closeAnd(() => props.onRemind("tomorrow"))}
              />
            </View>
          ) : null}
          <ActionRow label={gt`Mark unread`} onPress={closeAnd(props.onMarkUnread)} />
          {mine && props.canReact && !props.readOnly ? (
            <>
              <ActionRow label={gt`Edit`} onPress={closeAnd(props.onEdit)} />
              <ActionRow label={gt`Delete`} danger onPress={closeAnd(props.onDelete)} />
            </>
          ) : null}
        </View>
      </SheetScrollView>
    </Sheet>
  );
}

function ActionRow(props: {
  readonly label: string;
  readonly danger?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="min-h-11 justify-center rounded-xl px-3 py-2.5 active:bg-subtle"
    >
      <Text
        className={cn(
          "font-t3-medium text-base",
          props.danger ? "text-danger-foreground" : "text-foreground",
        )}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

export function ForwardPickerSheet(props: {
  readonly message: TeamRelayChatMessage | null;
  readonly overview: TeamRelayChatOverview;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onSelect: (destination: ForwardDestination) => void;
}) {
  const gt = useGT();
  const [filter, setFilter] = useState("");
  if (props.message === null) return null;

  const destinations = forwardDestinations(props.overview, filter);

  return (
    <Sheet open title={gt`Forward message`} onClose={props.onClose}>
      <SheetScrollView contentContainerClassName="gap-3 px-5 pb-8 pt-2">
        <TextInput
          accessibilityLabel={gt`Filter channels and people`}
          className="min-h-10 rounded-xl border border-border-subtle px-3 py-2 text-sm text-foreground"
          placeholder={gt`Search channels and people…`}
          value={filter}
          onChangeText={setFilter}
        />
        {destinations.length === 0 ? (
          <Text className="py-4 text-center text-sm text-foreground-muted">
            {gt`No matching destinations.`}
          </Text>
        ) : (
          <View className="gap-1">
            {destinations.map((dest) => {
              const key =
                dest._tag === "conversation"
                  ? `c:${dest.channel.groupId}`
                  : `p:${dest.person.pubkey}`;
              const label =
                dest._tag === "conversation"
                  ? dest.channel.kind === "dm"
                    ? dest.title
                    : `# ${dest.title}`
                  : dest.person.displayName;
              const subtitle =
                dest._tag === "conversation"
                  ? dest.channel.kind === "dm"
                    ? gt`Direct message`
                    : gt`Channel`
                  : gt`Start direct message`;
              return (
                <Pressable
                  key={key}
                  disabled={props.busy}
                  accessibilityRole="button"
                  onPress={() => props.onSelect(dest)}
                  className="rounded-xl border border-border-subtle px-3.5 py-2.5 active:bg-subtle disabled:opacity-50"
                >
                  <Text className="font-t3-medium text-sm text-foreground">{label}</Text>
                  <Text className="text-xs text-foreground-muted">{subtitle}</Text>
                </Pressable>
              );
            })}
          </View>
        )}
      </SheetScrollView>
    </Sheet>
  );
}
