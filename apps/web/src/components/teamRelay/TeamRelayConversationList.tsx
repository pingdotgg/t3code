import { useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import {
  isPingRowUnread,
  listPingRows,
  moveConversation,
  pingScope,
  pingActivity,
  reorderSection,
  toggleSection,
} from "@t3tools/client-runtime/state/ping-sidebar";
import { placeConversation } from "@t3tools/client-runtime/state/ping-sidebar-document";
import {
  messageAvatars,
  pingSidebarRows,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import { presenceByPerson } from "@t3tools/client-runtime/state/team-relay-presence";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  teamRelayConversationKey,
  type TeamRelayChatChannel,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArchiveIcon,
  BellOffIcon,
  EllipsisIcon,
  StarIcon,
  FolderPlusIcon,
  Settings2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CompassIcon,
  CornerDownLeftIcon,
  HashIcon,
  LockIcon,
  ShieldCheckIcon,
  PlusIcon,
  SearchIcon,
  SquarePenIcon,
  PencilLineIcon,
} from "lucide-react";
import { useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";

import { isRelayAdminRole } from "../comms/comms.logic";
import { handleSplitAltClick, handleSplitAuxClick, handleSplitKeyDown } from "../split/openInSplit";
import { paneTargetKey, type PaneTarget } from "../split/paneTargets";
import { splitDragSourceProps } from "../split/useSplitDrag";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { PingConversationMenu, type PingMenuTarget } from "./PingConversationMenu";
import { PingSectionDialog, type SectionEditor } from "./PingSectionDialog";
import { PingShortcuts, type PingView } from "./PingShortcuts";
import { PingHuddleIndicator } from "./ping/PingHuddleIndicator";
import { TeamRelayAvatar, TeamRelayGroupAvatar, TeamRelayPhotosContext } from "./TeamRelayAvatar";
import { TeamRelayChannelInfoDialog } from "./TeamRelayChannelDialogs";
import { usePresenceClock } from "./TeamRelayPresence";
import type { MessagingDialog } from "./messagingDialog";
import { distinctPeople, personKey, personOf } from "./teamRelayAvatar.logic";
import { conversationBadge } from "./teamRelayConversationList.logic";
import { PingPauseMenu } from "./ping/PingNotifyPause";
import { PingSectionMenu, PingSidebarBar } from "./ping/PingSidebarMenus";
import {
  openConversationKeys,
  revealedSections,
  useDrawnPingSections,
  usePingSidebarStore,
} from "./ping/pingSidebarStore";
import { usePingMarkAllRead } from "./ping/usePingMarkAllRead";
import { usePingNotifications } from "./ping/usePingNotifications";
import { usePingSidebarDrag } from "./ping/usePingSidebarDrag";
import { usePingCards, usePingSidebar, usePingSidebarImport } from "./usePingSidebar";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { flattenSplitPanes, paneCurrentTarget, useSplitViewStore } from "~/splitViewStore";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";

function dmIconForChannel(
  channel: TeamRelayChatChannel,
  overview: TeamRelayChatOverview,
  presence: ReturnType<typeof presenceByPerson>,
): ReactNode {
  const me = personKey(overview.me, overview.people);
  const others = distinctPeople(channel.members, overview.people).filter((key) => key !== me);
  if (others.length > 1) {
    return <TeamRelayGroupAvatar pubkeys={others} people={overview.people} size={20} />;
  }
  const peer = others[0] ?? channel.groupId;
  return (
    <TeamRelayAvatar
      pubkey={peer}
      people={overview.people}
      size={20}
      surface="sidebar"
      presence={personOf(peer, overview.people)?.bot ? "online" : (presence.get(peer) ?? "offline")}
    />
  );
}

const NO_SECTIONS: ReturnType<typeof listPingRows<ReturnType<typeof pingSidebarRows>[number]>> = [];

/** Arrow keys move between conversations, Home and End jump to the ends. */
function moveFocus(event: KeyboardEvent<HTMLElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
  const links = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-conversation]")];
  const index = links.indexOf(event.target as HTMLElement);
  if (index === -1) return;
  event.preventDefault();
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? links.length - 1
        : Math.min(Math.max(index + (event.key === "ArrowDown" ? 1 : -1), 0), links.length - 1);
  links[next]?.focus();
}

export function TeamRelayConversationList({
  environmentId,
  overview,
  selected,
  searchQuery = "",
  onSelect,
  onOverviewChanged,
  onDialog,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly selected: TeamRelayConversation | null;
  readonly searchQuery?: string;
  readonly onOverviewChanged: () => void;
  readonly onSelect: () => void;
  readonly onDialog: (
    dialog: Exclude<MessagingDialog, null>,
    options?: { readonly initialQuery?: string },
  ) => void;
}) {
  const gt = useGT();
  const live = useEnvironmentQuery(
    teamRelayEnvironment.chatLive({ environmentId, input: { conversation: selected } }),
  );
  const now = usePresenceClock();
  const presence = presenceByPerson(overview.people, live.data?.presence, now);
  const selectedKey = selected ? teamRelayConversationKey(selected) : null;
  const splitColumns = useSplitViewStore((state) => state.columns);
  const focusedPaneId = useSplitViewStore((state) => state.focusedPaneId);
  const splitPaneIndexByConvKey = new Map<string, number>();
  const allSplitPanes = flattenSplitPanes(splitColumns);
  if (allSplitPanes.length > 1) {
    allSplitPanes.forEach((pane, idx) => {
      if (pane.id === focusedPaneId) return;
      const target = paneCurrentTarget(pane);
      if (target?.kind === "messaging-chat" && target.conversationKey) {
        splitPaneIndexByConvKey.set(target.conversationKey, idx + 1);
      }
    });
  }

  const scope = pingScope(environmentId, overview.me);
  const { on, layout, change, synced, mutes } = usePingSidebar(environmentId, scope);
  const revealed = usePingSidebarStore((state) => revealedSections(state, scope));
  const toggleRevealed = usePingSidebarStore((state) => state.toggleRevealed);
  const requestedView = usePingSidebarStore((state) => state.requestedView);
  const requestView = usePingSidebarStore((state) => state.requestView);
  const notifications = usePingNotifications(environmentId);
  const pause = notifications ? (
    <PingPauseMenu notifications={notifications} now={now} variant="sidebar" />
  ) : null;
  const shortcutsOn = isPingFeatureOn(useServerConfigs().get(environmentId), "shortcuts");
  const markAllRead = usePingMarkAllRead(environmentId);
  const [menu, setMenu] = useState<PingMenuTarget | null>(null);
  const [editor, edit] = useState<SectionEditor | null>(null);
  const [info, setInfo] = useState<{ id: string; leave: boolean } | null>(null);
  const [chosenView, chooseView] = useState<PingView>(null);
  // The command palette or a key may ask for one before this list is on screen.
  const view = requestedView ?? chosenView;
  const setView = (next: PingView) => {
    requestView(null);
    chooseView(next);
  };
  const activity = useAtomValue(pingActivity(scope));
  const recent = useSyncExternalStore(activity.subscribe, activity.read);
  const overrides = useClientSettings((settings) => settings.messagingConversationNotify);
  const navigate = useNavigate();
  const cards = usePingCards(environmentId, overview);
  const avatars = messageAvatars(
    overview.people,
    cards.data?.source === "trusphere" ? cards.data.cards : undefined,
  );
  const status = useEnvironmentQuery(teamRelayEnvironment.status({ environmentId, input: {} }));
  const channels = new Map(overview.channels.map((channel) => [channel.groupId, channel]));
  const detailChannel = info ? channels.get(info.id) : undefined;
  const query = searchQuery.trim();
  const activeView = query ? null : view;
  const rows = pingSidebarRows(
    overview,
    overrides,
    selectedKey,
    live.data?.pings,
    mutes?.muted,
    mutes?.mentions,
  );
  usePingSidebarImport(environmentId, scope, on, mutes, [
    ...rows.map((row) => row.key),
    ...overview.channels.flatMap(({ kind, groupId }) =>
      kind === "t3_thread" ? [`g:${groupId}`] : [],
    ),
  ]);
  const drafts = new Set(recent.drafts.map((item) => item.key));
  const unread = rows.filter(isPingRowUnread);
  const mentions = unread.filter((row) => row.mentionCount);
  const showGroups = !activeView || activeView === "unread" || activeView === "mentions";
  const listed = listPingRows(rows, layout, {
    query,
    only: activeView === "unread" || activeView === "mentions" ? activeView : null,
    selected: selectedKey,
    confidentialMode: overview.confidentialMode,
    view: synced
      ? {
          settings: synced.settings,
          now,
          activityKnown: overview.activityKnown === true,
          open: openConversationKeys(splitColumns),
          drafts,
          revealed,
        }
      : undefined,
  });
  // Drafts, Threads and the others take the place of the conversations.
  const sections = showGroups ? listed : NO_SECTIONS;
  useDrawnPingSections(scope, sections);
  /** Puts a conversation just above another in a section, or at its end. */
  const place = (key: string, sectionId: string, above: string | null) => {
    if (!synced) return;
    const listed = sections.find((section) => section.id === sectionId)?.rows ?? [];
    const row = rows.find((candidate) => candidate.key === key);
    synced.update(
      placeConversation(
        synced.entries,
        key,
        row?.section === sectionId ? null : sectionId,
        listed.map((entry) => entry.key),
        above,
      ),
    );
  };
  const { drag, onPointerDown } = usePingSidebarDrag({
    canDrop: (key, drop) => {
      const row = rows.find((candidate) => candidate.key === key);
      const target = sections.find((section) => section.id === drop.section);
      if (!row || !target) return false;
      if (target.kind !== "pinned" && target.kind !== "custom" && target.id !== row.section)
        return false;
      const index = target.rows.findIndex((entry) => entry.key === key);
      // Where it already is.
      if (index === -1) return true;
      return (
        drop.above !== undefined &&
        drop.above !== key &&
        drop.above !== (target.rows[index + 1]?.key ?? null)
      );
    },
    onDrop: (key, drop) => {
      if (drop.above !== undefined) place(key, drop.section, drop.above);
      else {
        const own = rows.find((row) => row.key === key)?.section === drop.section;
        change(moveConversation(layout, key, own ? null : drop.section));
      }
    },
  });
  const menuSection = menu
    ? sections.find((section) => section.rows.some((row) => row.key === menu.row.key))
    : undefined;
  const menuIndex = menuSection?.rows.findIndex((row) => row.key === menu?.row.key) ?? -1;
  const canPlace =
    synced && menuSection && menuSection.kind !== "muted" && !query && !activeView
      ? menuSection
      : null;
  const names = {
    channels: gt`Channels`,
    dms: gt`Direct messages`,
    confidential: gt`Confidential`,
    pinned: gt`Starred`,
    muted: gt`Muted`,
    archived: gt`Archived`,
    custom: "",
  };
  const select = () => {
    setView(null);
    onSelect();
  };
  const customSectionActions = (id: string) => {
    const index = layout.custom.findIndex((section) => section.id === id);
    const section = layout.custom[index];
    if (!section) return {};
    const move = (step: 1 | -1) => () => change(reorderSection(layout, id, step));
    return {
      onRename: () => edit({ mode: "rename", section }),
      onRemove: () => edit({ mode: "remove", section }),
      onMoveUp: index > 0 ? move(-1) : undefined,
      onMoveDown: index < layout.custom.length - 1 ? move(1) : undefined,
    };
  };
  return (
    <TeamRelayPhotosContext value={(key) => avatars(key).picture}>
      <nav
        className="flex w-full min-w-0 flex-col gap-2"
        aria-label={gt`Conversations`}
        onKeyDown={moveFocus}
      >
        {query ? (
          <button
            type="button"
            data-conversation
            data-sidebar-row="conv:search-all"
            className="flex min-h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-sidebar-foreground text-xs outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            onClick={() => onDialog("search", { initialQuery: query })}
          >
            <SearchIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{gt`Search all messages for "${{ query }}"`}</span>
            <CornerDownLeftIcon aria-hidden className="size-3 shrink-0" />
          </button>
        ) : (
          <PingShortcuts
            environmentId={environmentId}
            scope={scope}
            view={view}
            setView={setView}
            rows={rows}
            overview={overview}
            activity={activity}
            recent={recent}
            unread={unread.length}
            mentions={mentions.reduce((total, row) => total + row.mentionCount, 0)}
            onDialog={onDialog}
            onSelect={select}
          />
        )}
        {!synced && pause && !query && !view ? (
          <div className="flex h-7 items-center">{pause}</div>
        ) : null}
        {synced && !query && !view ? (
          <PingSidebarBar
            synced={synced}
            rows={rows}
            mutedCount={rows.filter((row) => row.muted).length}
            onManage={() => edit({ mode: "manage" })}
            onMarkAllRead={shortcutsOn ? markAllRead : undefined}
          >
            {pause}
          </PingSidebarBar>
        ) : null}
        {showGroups &&
        !sections.length &&
        (query || activeView || synced?.settings.prefs.unreadOnly) ? (
          <p className="px-2 py-3 text-sm text-sidebar-muted-foreground">
            {query ? gt`No conversations found` : gt`You're all caught up.`}
          </p>
        ) : null}
        {showGroups
          ? sections.map((section) => {
              const title = section.name ?? names[section.kind];
              const add =
                section.kind === "channels" ? "create" : section.kind === "dms" ? "dm" : null;
              return (
                <ConversationSection
                  key={section.id}
                  id={section.id}
                  dropping={drag?.drop?.section === section.id && drag.drop.above === undefined}
                  title={title}
                  open={section.open}
                  icon={
                    section.kind === "pinned" ? (
                      <StarIcon className="size-3.5 fill-current text-warning" />
                    ) : section.kind === "muted" ? (
                      <BellOffIcon className="size-3.5" />
                    ) : section.emoji ? (
                      <span aria-hidden>{section.emoji}</span>
                    ) : null
                  }
                  count={!section.open && section.kind === "muted" ? section.count : 0}
                  onToggle={
                    query || activeView
                      ? undefined
                      : () => change(toggleSection(layout, section.id))
                  }
                  onEdit={
                    !synced && section.kind === "custom"
                      ? () => edit({ mode: "manage" })
                      : undefined
                  }
                  menu={
                    synced &&
                    !query &&
                    !activeView &&
                    section.kind !== "muted" &&
                    section.kind !== "archived" ? (
                      <PingSectionMenu
                        synced={synced}
                        rows={rows}
                        section={section}
                        title={title}
                        {...customSectionActions(section.id)}
                      />
                    ) : null
                  }
                  add={add}
                  onDialog={onDialog}
                >
                  {section.open && section.count === 0 && add ? (
                    <SidebarMenu>
                      <SidebarMenuItem>
                        <SidebarMenuButton
                          data-conversation
                          variant="utility"
                          onClick={() => onDialog(add === "dm" ? "dm" : "browse")}
                        >
                          {add === "dm" ? (
                            <SquarePenIcon aria-hidden />
                          ) : (
                            <CompassIcon aria-hidden />
                          )}
                          <span>{add === "dm" ? gt`New message` : gt`Browse channels`}</span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    </SidebarMenu>
                  ) : null}
                  {section.kind === "custom" && section.open && !section.count ? (
                    <p className="ps-6 py-1 text-xs text-sidebar-muted-foreground">
                      {synced
                        ? gt`Drag a conversation here, or use its menu.`
                        : gt`Use a conversation’s menu to move it here.`}
                    </p>
                  ) : null}
                  {section.open && section.count && !section.rows.length && !section.inactive ? (
                    <p className="ps-6 py-1 text-xs text-sidebar-muted-foreground">{gt`Nothing unread here.`}</p>
                  ) : null}
                  <SidebarMenu compact>
                    {section.rows.map((row, index) => {
                      const { key, conversation, kind, title: label, muted } = row;
                      const channel =
                        conversation._tag === "group" ? channels.get(conversation.groupId) : null;
                      const direct = row.section !== "channels";
                      const splitTarget: PaneTarget = {
                        kind: "messaging-chat",
                        environmentId,
                        conversationKey: key,
                      };
                      const active = key === selectedKey;
                      const pane = !active ? splitPaneIndexByConvKey.get(key) : undefined;
                      // A muted conversation says at most that it mentions this person.
                      const quiet = muted && !isPingRowUnread(row);
                      const { bold, pill } = conversationBadge(
                        {
                          count: muted ? 0 : row.unreadCount,
                          mentions: row.mentionCount,
                          dot: !muted && row.fresh,
                        },
                        direct,
                      );
                      const splitDrag = splitDragSourceProps({
                        kind: "target",
                        target: splitTarget,
                        title: label,
                      });
                      const drop = drag?.drop?.section === section.id ? drag.drop : null;
                      return (
                        <SidebarMenuItem key={key}>
                          {drop?.above === key ? <DropLine edge="top" /> : null}
                          {drop?.above === null && index === section.rows.length - 1 ? (
                            <DropLine edge="bottom" />
                          ) : null}
                          <SidebarMenuButton
                            data-conversation
                            data-conversation-key={key}
                            data-sidebar-row={`conv:${key}`}
                            data-in-split-pane={pane ? "true" : undefined}
                            data-pane-target-key={paneTargetKey(splitTarget)}
                            data-unread={(bold && !quiet) || undefined}
                            aria-description={
                              pane
                                ? gt`Open in split pane ${{ number: pane }}`
                                : kind === "confidential"
                                  ? gt`Confidential`
                                  : undefined
                            }
                            variant="tinted"
                            size="conversation"
                            isActive={active}
                            className={cn(
                              pane && "bg-sidebar-row-selected/55",
                              muted && !active && "opacity-70",
                              menu?.row.key === key && "bg-sidebar-row-hover",
                              drag?.key === key && "opacity-50",
                            )}
                            render={
                              <Link
                                to="/ping/chat"
                                search={{ c: key }}
                                title={
                                  kind === "confidential" ? gt`Confidential · ${{ label }}` : label
                                }
                                {...splitDrag}
                                onPointerDown={(event) => {
                                  splitDrag.onPointerDown(event);
                                  if (synced && !query && !activeView && !muted && !row.archived)
                                    onPointerDown(key, event);
                                }}
                                onClick={(event) => {
                                  if (!handleSplitAltClick(event, splitTarget, label)) select();
                                }}
                                onAuxClick={(event) => {
                                  handleSplitAuxClick(event, splitTarget, label);
                                }}
                                onKeyDown={(event) => {
                                  handleSplitKeyDown(event, splitTarget, label);
                                }}
                                onContextMenu={(event) => {
                                  if (row.archived) return;
                                  event.preventDefault();
                                  event.stopPropagation();
                                  const { clientX: x, clientY: y, currentTarget: trigger } = event;
                                  setMenu({
                                    row,
                                    trigger,
                                    anchor:
                                      x || y
                                        ? {
                                            getBoundingClientRect: () => DOMRect.fromRect({ x, y }),
                                          }
                                        : trigger,
                                  });
                                }}
                              />
                            }
                          >
                            <span
                              className="flex size-5 shrink-0 items-center justify-center [&>svg]:size-4"
                              aria-hidden
                            >
                              {row.archived ? (
                                <ArchiveIcon />
                              ) : kind === "dm" && channel ? (
                                dmIconForChannel(channel, overview, presence)
                              ) : kind === "confidential" ? (
                                <ShieldCheckIcon />
                              ) : kind === "public" ? (
                                <HashIcon />
                              ) : (
                                <LockIcon />
                              )}
                            </span>
                            <span
                              className={cn(
                                "flex-1 truncate",
                                bold && !quiet && "font-semibold text-sidebar-foreground",
                              )}
                            >
                              {label}
                            </span>
                            <PingHuddleIndicator
                              environmentId={environmentId}
                              conversation={conversation}
                              people={overview.people}
                            />
                            {drafts.has(key) ? (
                              <PencilLineIcon aria-label={gt`Draft`} className="size-3.5" />
                            ) : null}
                            {pane ? (
                              <span
                                aria-hidden
                                className="rounded bg-sidebar-border/70 px-1 text-2xs tabular-nums text-sidebar-foreground"
                              >
                                {pane}
                              </span>
                            ) : null}
                            {!quiet && pill ? (
                              <CountPill
                                value={pill.value}
                                label={
                                  pill.kind === "mention"
                                    ? gt`${{ count: pill.value }} mentions`
                                    : gt`${{ count: pill.value }} unread`
                                }
                              />
                            ) : bold && !quiet ? (
                              <span className="sr-only">{gt`Unread`}</span>
                            ) : null}
                          </SidebarMenuButton>
                          {!row.archived ? (
                            <div className="absolute end-1 top-1/2 flex -translate-y-1/2 rounded-md bg-sidebar opacity-0 group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 pointer-coarse:opacity-100">
                              <Button
                                size="icon-xs"
                                variant="ghost-muted"
                                aria-label={gt`Options for ${{ label }}`}
                                onClick={(event) =>
                                  setMenu({
                                    row,
                                    trigger: event.currentTarget,
                                    anchor: event.currentTarget,
                                  })
                                }
                              >
                                <EllipsisIcon />
                              </Button>
                            </div>
                          ) : null}
                        </SidebarMenuItem>
                      );
                    })}
                    {section.open && section.inactive ? (
                      <SidebarMenuItem>
                        <SidebarMenuButton
                          data-conversation
                          variant="utility"
                          size="conversation"
                          aria-expanded={section.revealed}
                          onClick={() => toggleRevealed(scope, section.id)}
                        >
                          <span>
                            {section.revealed
                              ? gt`Hide ${{ count: section.inactive }} inactive`
                              : gt`${{ count: section.inactive }} inactive · Show all`}
                          </span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    ) : null}
                  </SidebarMenu>
                </ConversationSection>
              );
            })
          : null}
        {!query && !view ? (
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton variant="utility" onClick={() => edit({ mode: "new" })}>
                <FolderPlusIcon />
                {gt`Create section`}
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        ) : null}
      </nav>
      {menu ? (
        <PingConversationMenu
          environmentId={environmentId}
          target={menu}
          layout={layout}
          change={change}
          edit={edit}
          close={() => setMenu(null)}
          onMutedChange={mutes ? (muted) => mutes.set(menu.row.key, muted) : undefined}
          onMoveUp={
            canPlace && menuIndex > 0
              ? () => place(menu.row.key, canPlace.id, canPlace.rows[menuIndex - 1]!.key)
              : undefined
          }
          onMoveDown={
            canPlace && menuIndex < canPlace.rows.length - 1
              ? () => place(menu.row.key, canPlace.id, canPlace.rows[menuIndex + 2]?.key ?? null)
              : undefined
          }
          details={(leave) => {
            if (menu.row.conversation._tag === "group")
              setInfo({ id: menu.row.conversation.groupId, leave });
          }}
        />
      ) : null}
      {editor ? (
        <PingSectionDialog
          editor={editor}
          layout={layout}
          change={change}
          synced={on}
          close={() => edit(null)}
        />
      ) : null}
      {detailChannel && info ? (
        <TeamRelayChannelInfoDialog
          environmentId={environmentId}
          overview={overview}
          channel={detailChannel}
          isOrgAdmin={isRelayAdminRole(status.data?.identity?.orgRole ?? null)}
          confirmLeave={info.leave}
          onChanged={onOverviewChanged}
          onClose={() => setInfo(null)}
          onLeft={() => {
            setInfo(null);
            if (selectedKey === "g:" + detailChannel.groupId) void navigate({ to: "/ping/chat" });
          }}
        />
      ) : null}
    </TeamRelayPhotosContext>
  );
}

/** A Slack-style section: a caret title that folds it, and an add button shown on hover. */
function ConversationSection({
  id,
  dropping,
  menu,
  title,
  open,
  icon,
  count,
  onEdit,
  onToggle,
  add = null,
  onDialog,
  children,
}: {
  readonly id: string;
  /** A dragged conversation would land in it. */
  readonly dropping: boolean;
  readonly menu: ReactNode;
  readonly title: string;
  readonly open: boolean;
  readonly icon: ReactNode;
  readonly count: number;
  readonly onEdit?: (() => void) | undefined;
  readonly onToggle?: (() => void) | undefined;
  /** Channels add by creating or browsing; DMs by starting a new message. */
  readonly add?: "create" | "dm" | null;
  readonly onDialog?: ((dialog: "create" | "browse" | "dm") => void) | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const [menuOpen, setMenuOpen] = useState(false);
  const Caret = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <section
      aria-label={title}
      data-ping-section={id}
      className={cn(
        "group/section flex min-w-0 flex-col gap-0.5 rounded-md",
        dropping && "bg-sidebar-row-hover",
      )}
    >
      <div className="flex h-7 items-center gap-1 pr-1">
        {onToggle ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={onToggle}
            className="flex h-6 flex-1 min-w-0 cursor-pointer items-center gap-1 rounded-md px-1 font-medium text-sidebar-foreground/80 text-sm outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <Caret aria-hidden className="size-3.5 shrink-0" />
            {icon}
            <span className="truncate">{title}</span>
            {count ? <span className="text-xs tabular-nums">{count}</span> : null}
          </button>
        ) : (
          <p className="truncate px-2 font-medium text-sidebar-foreground/80 text-sm">{title}</p>
        )}
        {onEdit ? (
          <span className="opacity-0 group-focus-within/section:opacity-100 group-hover/section:opacity-100 pointer-coarse:opacity-100">
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Edit sections`}
              onClick={onEdit}
            >
              <Settings2Icon />
            </Button>
          </span>
        ) : null}
        {menu ? (
          <span className="opacity-0 group-focus-within/section:opacity-100 group-hover/section:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100">
            {menu}
          </span>
        ) : null}
        {add && onDialog ? (
          <span
            className={cn(
              "ml-auto flex opacity-0 group-focus-within/section:opacity-100 group-hover/section:opacity-100 pointer-coarse:opacity-100",
              menuOpen && "opacity-100",
            )}
          >
            {add === "dm" ? (
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`New message`}
                onClick={() => onDialog("dm")}
              >
                <PlusIcon />
              </Button>
            ) : (
              <Menu open={menuOpen} onOpenChange={setMenuOpen}>
                <MenuTrigger
                  render={
                    <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Add channels`} />
                  }
                >
                  <PlusIcon />
                </MenuTrigger>
                <MenuPopup align="start">
                  <MenuItem onClick={() => onDialog("create")}>
                    <PlusIcon />
                    <T>New channel</T>
                  </MenuItem>
                  <MenuItem onClick={() => onDialog("browse")}>
                    <CompassIcon />
                    <T>Browse channels</T>
                  </MenuItem>
                </MenuPopup>
              </Menu>
            )}
          </span>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/** Where a dragged conversation would go. */
function DropLine({ edge }: { readonly edge: "top" | "bottom" }) {
  return (
    <span
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-primary",
        edge === "top" ? "-top-px" : "-bottom-px",
      )}
    />
  );
}

/** The one count pill: mentions anywhere, and unread messages in a DM. */
function CountPill({ label, value }: { readonly label: string; readonly value: number }) {
  return (
    <span
      aria-label={label}
      data-count-pill
      className="ml-auto inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 font-semibold text-2xs text-primary-foreground tabular-nums leading-none"
    >
      {value > 99 ? "99+" : value}
    </span>
  );
}
