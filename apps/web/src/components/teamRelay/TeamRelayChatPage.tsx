import { useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import { pingScope, pingActivity, groupPingRows } from "@t3tools/client-runtime/state/ping-sidebar";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import { pingSidebarRows } from "@t3tools/client-runtime/state/team-relay-messaging";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  teamRelayConversationKey,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { CompassIcon, MessagesSquareIcon, SquarePenIcon } from "lucide-react";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";

import { isRelayAdminRole } from "../comms/comms.logic";
import { SharedThreadView } from "../sharedThread/SharedThreadView";
import { WorkspacePaneContext } from "../split/splitViewContext";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { useSidebarMobile } from "../ui/sidebar";
import { MessagingHeader } from "./MessagingHeader";
import {
  TeamRelayBrowseChannelsDialog,
  TeamRelayCreateChannelDialog,
  TeamRelayNewDmDialog,
} from "./TeamRelayChannelDialogs";
import { TeamRelayConversationPane, type TeamRelayJump } from "./TeamRelayConversationPane";
import { TeamRelaySearchDialog } from "./TeamRelaySearchDialog";
import {
  openMessagingDialog,
  useMessagingDialog,
  useMessagingDialogInitialQuery,
  type MessagingDialog,
} from "./messagingDialog";
import { parseConversationKey } from "./teamRelayChat.logic";
import { PingKeywords } from "./ping/PingNotifyKeywords";
import { usePingMarkAllRead } from "./ping/usePingMarkAllRead";
import { usePingSidebarWalk } from "./ping/usePingSidebarWalk";
import { usePingUnreadKeys } from "./ping/usePingUnreadKeys";
import { usePingSidebar } from "./usePingSidebar";
import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { useClientSettings } from "~/hooks/useSettings";
import { resolveShortcutCommand } from "~/keybindings";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";

const MESSAGING_COMMANDS = new Set([
  "chat.find",
  "messaging.search",
  "messaging.previous",
  "messaging.next",
]);

/**
 * Messaging: channels, DMs and confidential DMs. Messages reach the browser only for the
 * conversation on screen; the rest send a small ping. A link to a shared thread from before it
 * moved to the Threads list still opens it here.
 */
export function TeamRelayChat({
  environmentId,
  conversationKeyOverride,
  onSelectConversation,
}: {
  readonly environmentId: EnvironmentId;
  readonly conversationKeyOverride?: string;
  readonly onSelectConversation?: (conversation: TeamRelayConversation | null) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const pane = useContext(WorkspacePaneContext);
  const search = useSearch({ strict: false }) as {
    readonly c?: string;
    readonly m?: string;
    readonly thread?: boolean;
  };
  const activeConversationKey =
    conversationKeyOverride !== undefined ? conversationKeyOverride : search.c;
  const conversation = parseConversationKey(activeConversationKey);
  const overview = useEnvironmentQuery(
    teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
    messages,
  );
  const status = useEnvironmentQuery(teamRelayEnvironment.status({ environmentId, input: {} }));
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const fetchAround = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Messaging",
    reportFailure: false,
  });
  const dialog = useMessagingDialog();
  const initialSearchQuery = useMessagingDialogInitialQuery();
  const setDialog = openMessagingDialog;
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const scope = pingScope(environmentId, overview.data?.me ?? "");
  const { drafts } = useAtomValue(pingActivity(scope));
  const { on: sidebarOn, layout, synced, mutes } = usePingSidebar(environmentId, scope);
  const shortcutsOn = isPingFeatureOn(useServerConfigs().get(environmentId), "shortcuts");
  const walkSidebar = usePingSidebarWalk({ environmentId, scope, layout, synced, mutes });
  const overrides = useClientSettings((settings) => settings.messagingConversationNotify);
  const [jump, setJump] = useState<(TeamRelayJump & { conversationKey: string }) | null>(null);
  const [notice, setNotice] = useState<{ groupId: string; text: string } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const isOrgAdmin = isRelayAdminRole(status.data?.identity?.orgRole ?? null);

  const select = (next: TeamRelayConversation | null) => {
    setJump(null);
    if (onSelectConversation) {
      onSelectConversation(next);
      return;
    }
    void navigate({
      to: "/ping/chat",
      search: next ? { c: teamRelayConversationKey(next) } : {},
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the dialog store outlives this page; leaving Messaging closes whatever was open
  useEffect(() => () => openMessagingDialog(null), []);

  const lookup = useEffectEvent(
    (target: TeamRelayConversation, eventId: string, signal: AbortSignal) =>
      fetchAround(
        {
          environmentId,
          input: {
            _tag: "fetchAround",
            around: { conversation: target, eventId, before: 25, after: 25 },
          },
        },
        { signal },
      ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Search results and permalinks request a relay page centered on the URL's message.
  useEffect(() => {
    const target = parseConversationKey(search.c);
    const messageId = search.m;
    if (!target || !messageId) return;
    const controller = new AbortController();
    void lookup(target, messageId, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setJump({
        key: Date.now(),
        conversationKey: teamRelayConversationKey(target),
        messageId,
        thread: search.thread === true,
        page: result._tag === "Success" ? (result.value.around ?? null) : null,
      });
    });
    return () => controller.abort();
  }, [search.c, search.m, search.thread]);
  const switchConversation = useEffectEvent((step: 1 | -1, unreadOnly = false) => {
    const data = overview.data;
    if (!data || dialog) return;
    if (sidebarOn || shortcutsOn) {
      const next = walkSidebar(data, activeConversationKey ?? null, step, unreadOnly);
      if (next) select(next);
      return;
    }
    const choices = groupPingRows(
      pingSidebarRows(
        data,
        overrides,
        activeConversationKey ?? null,
        undefined,
        mutes?.muted,
        mutes?.mentions,
      ),
      layout,
      { searching: true },
    ).flatMap((section) => section.rows.map((row) => row.conversation));
    const current = choices.findIndex(
      (choice) => teamRelayConversationKey(choice) === activeConversationKey,
    );
    const next = choices[current < 0 ? (step > 0 ? 0 : choices.length - 1) : current + step];
    if (next) select(next);
  });
  const openSearch = useEffectEvent(() => setDialog("search"));
  const paneFocused = pane ? pane.isFocused : true;
  // Every chat pane reads the same dialog store, and stacked copies take the focus from each other.
  const shownDialog = paneFocused ? dialog : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A window keydown listener: Mod+F opens Messaging search while this pane is focused.
  useEffect(() => {
    if (!paneFocused) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || isCommandPaletteOpen()) return;
      const command = resolveShortcutCommand(event, keybindings, {
        matchCommand: (candidate) => MESSAGING_COMMANDS.has(candidate),
        readContext: () => ({ terminalFocus: false, previewFocus: false, messagingFocus: true }),
      });
      if (command === null || !MESSAGING_COMMANDS.has(command)) return;
      event.preventDefault();
      event.stopPropagation();
      if (command === "messaging.previous" || command === "messaging.next")
        switchConversation(command === "messaging.previous" ? -1 : 1);
      else openSearch();
    };
    const view = root.current?.ownerDocument.defaultView ?? window;
    view.addEventListener("keydown", onKeyDown, true);
    return () => view.removeEventListener("keydown", onKeyDown, true);
  }, [keybindings, paneFocused]);
  usePingUnreadKeys({
    enabled: shortcutsOn && paneFocused,
    keybindings,
    root,
    onStep: (step) => switchConversation(step, true),
    onMarkAllRead: usePingMarkAllRead(environmentId),
  });

  if (overview.data === null) {
    return (
      <>
        <MessagingHeader />
        {overview.error ? (
          <div className="grid justify-items-start gap-2 p-6" role="alert">
            <p className="text-destructive text-sm">
              {teamRelayFailure(overview.failure) ?? overview.error}
            </p>
            <Button size="xs" variant="outline" onClick={() => overview.refresh()}>
              <T>Try again</T>
            </Button>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1" aria-busy="true" aria-label={gt`Connecting to Ping`}>
            <p className="p-6 text-messaging-muted text-sm">{gt`Connecting to Ping…`}</p>
          </div>
        )}
      </>
    );
  }
  const data = overview.data;
  const groupId = conversation?._tag === "group" ? conversation.groupId : null;
  const matchedGroup =
    groupId === null ? null : (data.channels.find((c) => c.groupId === groupId) ?? null);
  const conversationAccessLost =
    pane?.isSplit === true && groupId !== null && (matchedGroup === null || !matchedGroup.member);

  const activeJump =
    jump?.conversationKey === search.c && jump?.messageId === search.m ? jump : null;

  return (
    <div ref={root} className="@container/messaging flex min-h-0 flex-1 flex-col">
      {conversationAccessLost ? (
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>
              <T>Channel unavailable</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>You no longer have access to this item.</T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <div className="flex items-center gap-2">
              {pane.canGoBackInPane ? (
                <Button size="sm" variant="outline" onClick={pane.onGoBackInPane}>
                  <T>Back</T>
                </Button>
              ) : null}
              <Button size="sm" variant="outline" onClick={pane.onClosePane}>
                <T>Close pane</T>
              </Button>
            </div>
          </EmptyContent>
        </Empty>
      ) : matchedGroup?.kind === "t3_thread" ? (
        <SharedThreadView
          key={matchedGroup.groupId}
          environmentId={environmentId}
          groupId={matchedGroup.groupId}
        />
      ) : conversation === null ? (
        <>
          {!pane?.isSplit ? <MessagingHeader hideTitle /> : null}
          <EmptyState overview={data} onDialog={setDialog} />
        </>
      ) : (
        <PingKeywords environmentId={environmentId}>
          <TeamRelayConversationPane
            drafts={drafts}
            key={`${environmentId}:${data.me}:${teamRelayConversationKey(conversation)}:${activeJump?.key ?? 0}`}
            environmentId={environmentId}
            overview={data}
            conversation={conversation}
            isOrgAdmin={isOrgAdmin}
            jump={activeJump}
            onBack={() => {
              select(null);
              // Below md the sidebar is a sheet; going back means showing the conversation list.
              if (isMobile) setOpenMobile(true);
            }}
            onSearch={() => setDialog("search")}
            onOverviewChanged={() => overview.refresh()}
          >
            {notice && notice.groupId === groupId ? (
              <p className="border-b bg-warning-surface px-4 py-1.5 text-xs" role="status">
                {notice.text}
                <Button size="xs" variant="link" onClick={() => setNotice(null)}>
                  <T context="dismiss a notice">Dismiss</T>
                </Button>
              </p>
            ) : null}
          </TeamRelayConversationPane>
        </PingKeywords>
      )}
      {shownDialog === "search" ? (
        <TeamRelaySearchDialog
          environmentId={environmentId}
          overview={data}
          currentGroupId={groupId}
          initialQuery={initialSearchQuery}
          onClose={() => setDialog(null)}
          onJump={(hitGroupId, messageId) =>
            void navigate({
              to: "/ping/chat",
              search: {
                c: teamRelayConversationKey({ _tag: "group", groupId: hitGroupId }),
                m: messageId,
              },
            })
          }
        />
      ) : null}
      {shownDialog === "create" ? (
        <TeamRelayCreateChannelDialog
          environmentId={environmentId}
          overview={data}
          onClose={() => setDialog(null)}
          onCreated={(created, warning) => {
            setDialog(null);
            setNotice(warning ? { groupId: created, text: warning } : null);
            overview.refresh();
            select({ _tag: "group", groupId: created });
          }}
        />
      ) : null}
      {shownDialog === "browse" ? (
        <TeamRelayBrowseChannelsDialog
          environmentId={environmentId}
          overview={data}
          onClose={() => setDialog(null)}
          onChanged={() => overview.refresh()}
          onOpen={(opened) => {
            setDialog(null);
            select({ _tag: "group", groupId: opened });
          }}
        />
      ) : null}
      {shownDialog === "dm" ? (
        <TeamRelayNewDmDialog
          environmentId={environmentId}
          overview={data}
          onClose={() => setDialog(null)}
          onStarted={(next) => {
            setDialog(null);
            select(next);
          }}
        />
      ) : null}
    </div>
  );
}

function EmptyState({
  overview,
  onDialog,
}: {
  readonly overview: TeamRelayChatOverview;
  readonly onDialog: (dialog: MessagingDialog) => void;
}) {
  const gt = useGT();
  const joined = overview.channels.some((channel) => channel.member);
  return (
    <Empty className="flex-1">
      <EmptyHeader>
        <EmptyMedia className="mb-4">
          <MessagesSquareIcon aria-hidden className="size-10 text-messaging-muted" />
        </EmptyMedia>
        <EmptyTitle>{joined ? gt`Pick a channel or conversation` : gt`Welcome to Ping`}</EmptyTitle>
        <EmptyDescription>
          {joined
            ? gt`Or start something new. Everything here is kept forever.`
            : gt`Message a teammate or a bot, or join a channel.`}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <div className="flex flex-wrap justify-center gap-2">
          <Button onClick={() => onDialog("dm")}>
            <SquarePenIcon />
            <T>New message</T>
          </Button>
          <Button variant="outline" onClick={() => onDialog("browse")}>
            <CompassIcon />
            <T>Browse channels</T>
          </Button>
        </div>
      </EmptyContent>
    </Empty>
  );
}
