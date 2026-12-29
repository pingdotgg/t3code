import type { TeamRelayLiveState } from "@t3tools/client-runtime/state/team-relay";
import {
  displayName,
  messagingConversationLevel,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import {
  forwardDestinations,
  type ForwardDestination,
  type MessagingConversationPrefs,
} from "@t3tools/client-runtime/state/team-relay-messaging-actions";
import { personPresence } from "@t3tools/client-runtime/state/team-relay-presence";
import type { MessagingConversationNotify } from "@t3tools/contracts/settings";
import type {
  TeamRelayChatChannel,
  TeamRelayChatOverview,
  TeamRelayChatSearchHit,
} from "@t3tools/contracts/teamRelayChat";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";

/** Overlay panel for Ping conversation settings (mute, pin, notifications, search, members). */
export function ConversationSettingsPanel(props: {
  readonly title: string;
  readonly conversationKey: string;
  readonly kind: TeamRelayChatChannel["kind"] | "confidential";
  readonly channel: TeamRelayChatChannel | undefined;
  readonly overview: TeamRelayChatOverview;
  readonly live: TeamRelayLiveState | null;
  readonly presenceNow: number;
  readonly prefs: MessagingConversationPrefs;
  readonly onClose: () => void;
  readonly onToggleMute: () => void;
  readonly onTogglePin: () => void;
  readonly onChooseNotify: (level: MessagingConversationNotify) => void;
  readonly onSearch: (query: string) => Promise<ReadonlyArray<TeamRelayChatSearchHit>>;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<ReadonlyArray<TeamRelayChatSearchHit> | null>(null);
  const [searching, setSearching] = useState(false);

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
    { id: "all", label: m(msg("All new messages")) },
    { id: "mentions", label: m(msg("Mentions and replies")) },
    { id: "nothing", label: m(msg("Nothing (muted)")) },
  ];

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          padding: 16,
        }}
        style={{ background: theme.groupedCard }}
      >
        <Text fontSize={17} fontWeight="semibold" color={theme.foreground}>
          {props.title}
        </Text>
        <Button compact label={m(msg("Done"))} onPress={props.onClose} />
      </View>
      <ScrollPage gap={16} paddingTop={12} paddingBottom={24} paddingHorizontal={16}>
        <View layout={{ gap: 12 }}>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <Text fontSize={15} color={theme.foreground}>
              {m(msg("Mute"))}
            </Text>
            <Switch
              accessibilityTitle={m(msg("Mute"))}
              value={muted}
              onChange={props.onToggleMute}
            />
          </View>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <Text fontSize={15} color={theme.foreground}>
              {m(msg("Pin conversation"))}
            </Text>
            <Switch
              accessibilityTitle={m(msg("Pin conversation"))}
              value={pinned}
              onChange={props.onTogglePin}
            />
          </View>
        </View>

        <View layout={{ gap: 8 }}>
          <Text fontSize={12} fontWeight="semibold" color={theme.muted}>
            {m(msg("NOTIFICATIONS"))}
          </Text>
          {notifyChoices.map((choice) => {
            const active = level === choice.id;
            return (
              <Pressable
                key={choice.id}
                onPress={() => props.onChooseNotify(choice.id)}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: 12,
                }}
                style={{ background: active ? theme.subtle : theme.groupedCard, cornerRadius: 12 }}
              >
                <Text fontSize={14} color={theme.foreground}>
                  {choice.label}
                </Text>
                {active ? (
                  <Text fontSize={14} fontWeight="semibold" color={theme.primary}>
                    {"✓"}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>

        <View layout={{ gap: 8 }}>
          <Text fontSize={12} fontWeight="semibold" color={theme.muted}>
            {m(msg("SEARCH IN CONVERSATION"))}
          </Text>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <TextInput
              placeholder={m(msg("Search messages…"))}
              onTextChanged={(change) => setQuery(change.text)}
              layout={{ flex: 1, minHeight: 40 }}
            />
            <Button
              compact
              tone="primary"
              label={searching ? m(msg("Searching…")) : m(msg("Search"))}
              disabled={searching || query.trim().length === 0}
              onPress={() => void runSearch()}
            />
          </View>
          {hits === null ? null : hits.length === 0 ? (
            <Text fontSize={13} color={theme.muted}>
              {m(msg("No matching messages."))}
            </Text>
          ) : (
            hits.slice(0, 20).map((hit) => (
              <View
                key={hit.message.id}
                layout={{ gap: 2, padding: 10 }}
                style={{ background: theme.groupedCard, cornerRadius: 10 }}
              >
                <Text fontSize={13} fontWeight="semibold" color={theme.foreground}>
                  {displayName(hit.message.author, props.overview.people)}
                </Text>
                <Text fontSize={14} color={theme.secondary} numberOfLines={3}>
                  {hit.message.content}
                </Text>
              </View>
            ))
          )}
        </View>

        {showMembers && props.channel !== undefined ? (
          <View layout={{ gap: 8 }}>
            <Text fontSize={12} fontWeight="semibold" color={theme.muted}>
              {m(msg`Members (${{ count: props.channel.members.length }})`)}
            </Text>
            {props.channel.members.map((pubkey) => {
              const person = props.overview.people.find((p) => p.pubkey === pubkey);
              const status = personPresence(
                pubkey,
                props.overview.people,
                props.live?.presence,
                props.presenceNow,
              );
              return (
                <View
                  key={pubkey}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: 10,
                  }}
                  style={{ background: theme.groupedCard, cornerRadius: 10 }}
                >
                  <Text fontSize={14} color={theme.foreground}>
                    {`${status === "online" ? "● " : "○ "}${displayName(pubkey, props.overview.people)}`}
                  </Text>
                  {person?.bot ? (
                    <Text fontSize={12} color={theme.muted}>
                      {m(msg("Bot"))}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}
      </ScrollPage>
    </View>
  );
}

/** Destination picker panel for forwarding a Ping message. */
export function ForwardPickerPanel(props: {
  readonly overview: TeamRelayChatOverview;
  readonly onClose: () => void;
  readonly onSelect: (destination: ForwardDestination) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [filter, setFilter] = useState("");
  const destinations = forwardDestinations(props.overview, filter);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          padding: 16,
        }}
        style={{ background: theme.groupedCard }}
      >
        <Text fontSize={17} fontWeight="semibold" color={theme.foreground}>
          {m(msg("Forward message"))}
        </Text>
        <Button compact label={m(msg("Cancel"))} onPress={props.onClose} />
      </View>
      <ScrollPage gap={8} paddingTop={12} paddingBottom={24} paddingHorizontal={16}>
        <TextInput
          placeholder={m(msg("Search channels and people…"))}
          onTextChanged={(change) => setFilter(change.text)}
          layout={{ minHeight: 40 }}
        />
        {destinations.length === 0 ? (
          <Text fontSize={14} color={theme.muted}>
            {m(msg("No matching destinations."))}
          </Text>
        ) : (
          destinations.map((dest) => {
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
            return (
              <Pressable
                key={key}
                onPress={() => props.onSelect(dest)}
                layout={{ padding: 12 }}
                style={{ background: theme.groupedCard, cornerRadius: 12 }}
              >
                <Text fontSize={15} color={theme.foreground}>
                  {label}
                </Text>
              </Pressable>
            );
          })
        )}
      </ScrollPage>
    </View>
  );
}
