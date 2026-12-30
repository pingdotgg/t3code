import { MenuOverlay } from "../../ui/MenuButton.tsx";
import {
  pingScope,
  pingActivity,
  mobilePingList,
  type SectionEdit,
} from "@t3tools/client-runtime/state/ping-sidebar";
import { messagingLayout } from "@t3tools/client-runtime/state/team-relay-messaging-prefs";
import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import {
  pingInbox,
  pingRecipients,
  type PingRecipient,
  type PingRow,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { RelativeTimeText } from "../../ui/RelativeTimeText.tsx";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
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
import { FieldRow } from "../settings/controls.tsx";
import { ListMessage } from "../forge/ForgeUI.tsx";
import {
  flipSavedMessage,
  useMessagingPrefs,
  updatePingLayout,
  flipConversationMute,
} from "./messagingPrefsStore.ts";
import {
  teamRelayEnvironment,
  useMessagingEnvironmentId,
  useTruSphereCards,
} from "./messagingState.ts";
import { PingAvatar } from "./PingAvatar.tsx";

/** apps/mobile's Messaging tab: every channel and DM on this server's relay. */
export function MessagingScreen() {
  const m = useMessages();
  const environmentId = useMessagingEnvironmentId();
  const [query, setQuery] = useState("");
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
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
                    title: m(msg("New message")),
                    systemImage: "square.and.pencil",
                  },
                ],
          onSelect: () => {
            if (environmentId !== null) navigation.navigate("NewMessage", { environmentId });
          },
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
        <ConversationList environmentId={environmentId} query={query} />
      )}
    </>
  );
}

function ConversationList(props: {
  readonly environmentId: EnvironmentId;
  readonly query: string;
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
  const { query } = props;
  const now = useSecondClock(true, (ms) => Math.floor(ms / 30000) * 30000);

  const overview = AsyncResult.getOrElse(overviewResult, () => null);
  const live = AsyncResult.getOrElse(liveResult, () => null);
  const cards = useTruSphereCards(environmentId, overview?.people);
  const scope = pingScope(environmentId, overview?.me ?? "");
  const activity = useAtomValue(pingActivity(scope));
  const recent = useSyncExternalStore(activity.subscribe, activity.read);
  const [filter, setFilter] = useState("all");
  const [editor, edit] = useState<SectionEdit | null>(null);
  const open = (conversationKey: string, thread?: string) =>
    navigation.navigate("MessagingConversation", {
      environmentId,
      conversationKey,
      ...(thread ? { thread } : {}),
    });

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

  const inbox = pingInbox(
    overview,
    live,
    now,
    prefs,
    query,
    m(msg("You")),
    m(msg("Attachment")),
    cards,
  );
  const layout = messagingLayout(prefs, scope);
  const change = (next: typeof layout) => updatePingLayout(scope, next);
  const {
    actions,
    submit,
    valid,
    label,
    confirm,
    title,
    links,
    sections,
    rowMenu,
    grouped,
    filter: current,
  } = mobilePingList({
    rows: inbox.flatMap((group) => group.rows),
    overview,
    layout,
    filter,
    query,
    activity,
    recent,
    m,
    setFilter,
    change,
    editor,
    edit,
    directory: () => navigation.navigate("NewMessage", { environmentId }),
    mute: (row) =>
      flipConversationMute({ key: row.key, kind: row.kind, global: "dms-and-mentions" }),
  });
  return (
    <ScrollPage
      key={editor ? "editor" : "list"}
      gap={20}
      paddingTop={12}
      paddingBottom={16}
      paddingHorizontal={16}
    >
      {editor ? (
        <GroupedSection title={label}>
          {editor.remove ? (
            <GroupedRow title={editor.name} />
          ) : (
            <FieldRow
              key={editor.id ?? "new"}
              placeholder={label}
              defaultValue={editor.name}
              autoFocus
              maxLength={48}
              onChange={(name) => edit({ ...editor, name })}
            />
          )}
          <GroupedRow title={confirm} disabled={!valid} onPress={submit} />
          <GroupedRow title={m(msg("Cancel"))} onPress={() => edit(null)} />
        </GroupedSection>
      ) : (
        <>
          {!query.trim() ? (
            <View>
              <GroupedRow title={title} icon="line.3.horizontal.decrease.circle" />
              <MenuOverlay
                accessibilityTitle={title}
                items={actions.map(({ id, title }) => ({
                  id,
                  title,
                  group: "",
                  on: id === current,
                }))}
                onSelect={(id) => actions.find((action) => action.id === id)?.select()}
              />
            </View>
          ) : null}
          {(grouped && !sections.length) || (!grouped && current !== "saved" && !links.length) ? (
            <Text color={theme.muted} fontSize={15}>
              {m(msg("No conversations found"))}
            </Text>
          ) : null}
          {sections.map((section) => (
            <GroupedSection key={section.id}>
              <ContextMenu
                items={section.options.map(({ id, title }) => ({ id, title }))}
                onSelect={(id) => section.options.find((option) => option.id === id)?.select()}
              >
                <GroupedRow
                  title={section.name}
                  icon={section.open ? "chevron.down" : "chevron.right"}
                  detail={section.unread ? String(section.unread) : ""}
                  onPress={section.toggle}
                  disabled={current !== "all" || !!query.trim()}
                />
              </ContextMenu>
              {section.rows.map((row) => {
                const menu = rowMenu(row);
                return (
                  <ContextMenu
                    key={row.key}
                    items={menu.map(({ id, title }) => ({ id, title }))}
                    onSelect={(id) => menu.find((option) => option.id === id)?.select()}
                  >
                    <ConversationRow row={row} onOpen={() => open(row.key)} />
                  </ContextMenu>
                );
              })}
            </GroupedSection>
          ))}
          {links.length ? (
            <GroupedSection>
              {links.map((link) => (
                <GroupedRow
                  key={link.sentId ?? link.key + (link.rootId ?? "")}
                  title={link.title}
                  subtitle={link.excerpt}
                  onPress={() => open(link.key, link.rootId)}
                />
              ))}
            </GroupedSection>
          ) : null}
          {current === "saved" && !prefs.savedMessages.length ? (
            <Text> {m(msg("No saved messages yet."))}</Text>
          ) : null}
          {current !== "saved" || prefs.savedMessages.length === 0 ? null : (
            <GroupedSection
              title={m(
                msg({ context: "Messaging list section, messages this person saved" })`Saved`,
              )}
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
        </>
      )}
    </ScrollPage>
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
      <PingAvatar avatar={row.avatar} channel={row.section === "channels"} size={40} />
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

export function NewMessageScreen() {
  const { environmentId } = useRoute().params as DetailRoutes["NewMessage"];
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const [query, setQuery] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const now = useSecondClock(true, (ms) => Math.floor(ms / 30000) * 30000);
  const result = useAtomValue(teamRelayEnvironment.chatOverview({ environmentId, input: {} }));
  const overview = AsyncResult.getOrElse(result, () => null);
  const live = AsyncResult.getOrElse(
    useAtomValue(teamRelayEnvironment.chatLive({ environmentId, input: { conversation: null } })),
    () => null,
  );
  const cards = useTruSphereCards(environmentId, overview?.people);
  const groups = overview ? pingRecipients(overview, live, now, query, cards) : [];
  const titles = {
    frequent: m(msg("Frequent")),
    people: m(msg("People")),
    channels: m(msg("Channels")),
    bots: m(msg("Bots")),
  };
  const labels = { own: m(msg("your bot")), team: m(msg("team bot")), bot: m(msg("bot")) };
  const choose = async (row: PingRecipient) => {
    if (busy) return;
    let conversationKey = row.key;
    if (row.kind === "person") {
      setBusy(true);
      setFailure(null);
      const started = await runAtomCommand(
        appAtomRegistry,
        teamRelayEnvironment.chatAction,
        { environmentId, input: { _tag: "startDm", people: [row.key] } },
        { reportFailure: false },
      );
      setBusy(false);
      if (started._tag !== "Success" || started.value.groupId === undefined) {
        setFailure(
          (started._tag === "Failure" ? teamRelayFailure(Cause.squash(started.cause)) : null) ??
            m(msg("Couldn't start the conversation.")),
        );
        return;
      }
      conversationKey = "g:" + started.value.groupId;
    }
    if (navigation.isFocused())
      navigation.replace("MessagingConversation", {
        environmentId,
        conversationKey,
        focusComposer: true,
      });
  };
  const error = failure ?? (result._tag === "Failure" ? formatQueryError(result.cause, m) : null);
  return (
    <ScrollPage gap={12} paddingTop={12} paddingHorizontal={16} paddingBottom={16}>
      <FieldRow
        key="to"
        label={m(msg("To"))}
        autoFocus
        verbatim
        defaultValue=""
        placeholder={m(msg("Type a name, channel, or bot"))}
        onChange={setQuery}
      />
      {error ? (
        <Text fontSize={14} color={theme.danger} numberOfLines={0}>
          {error}
        </Text>
      ) : null}
      {groups.map((group) => (
        <GroupedSection key={group.id} title={titles[group.id]}>
          {group.rows.map((row) => (
            <Pressable
              key={row.key}
              disabled={busy}
              onPress={() => void choose(row)}
              layout={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 12 }}
            >
              <PingAvatar avatar={row.avatar} channel={row.kind === "channel"} size={40} />
              <Text layout={{ flex: 1 }} fontSize={16} color={theme.foreground} numberOfLines={0}>
                {row.title + (row.botLabel ? " · " + labels[row.botLabel] : "")}
              </Text>
              {row.avatar.online ? (
                <Text fontSize={12} color={theme.muted}>
                  {m(msg("Online"))}
                </Text>
              ) : null}
            </Pressable>
          ))}
        </GroupedSection>
      ))}
      {overview && groups.length === 0 ? (
        <Text fontSize={14} color={theme.muted}>
          {m(msg("No matches"))}
        </Text>
      ) : null}
    </ScrollPage>
  );
}
