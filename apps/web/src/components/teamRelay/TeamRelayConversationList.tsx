import type { TeamRelayLiveState } from "@t3tools/client-runtime/state/team-relay";
import {
  teamRelayConversationKey,
  type TeamRelayChatChannel,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { T, useGT } from "gt-react";
import {
  ArchiveIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CompassIcon,
  CornerDownLeftIcon,
  HashIcon,
  LockIcon,
  PlusIcon,
  SearchIcon,
  SquarePenIcon,
} from "lucide-react";
import { useState, type KeyboardEvent, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { flattenSplitPanes, paneCurrentTarget, useSplitViewStore } from "~/splitViewStore";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import {
  handleSplitAltClick,
  handleSplitAuxClick,
  handleSplitKeyDown,
  showSplitContextMenu,
} from "../split/openInSplit";
import { splitDragSourceProps } from "../split/useSplitDrag";
import { paneTargetKey, type PaneTarget } from "../split/paneTargets";
import { Button } from "../ui/button";
import type { MessagingDialog } from "./messagingDialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { TeamRelayAvatar, TeamRelayGroupAvatar } from "./TeamRelayAvatar";
import { distinctPeople, personKey, presenceOf } from "./teamRelayAvatar.logic";
import { usePresenceClock } from "./TeamRelayPresence";
import { channelTitle, displayName, unreadOf } from "./teamRelayChat.logic";
import { conversationBadge } from "./teamRelayConversationList.logic";

function dmIconForChannel(
  channel: TeamRelayChatChannel,
  overview: TeamRelayChatOverview,
  presence: TeamRelayLiveState["presence"],
  now: number,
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
      presence={presenceOf(peer, overview.people, presence, now)}
    />
  );
}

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

/**
 * Channels, DMs, shared threads and confidential DMs; unread is bold, and only mentions and DMs
 * show a count. It lives in the main sidebar in Messaging mode: Messaging has one rail.
 */
export function TeamRelayConversationList({
  environmentId,
  overview,
  selected,
  searchQuery = "",
  onSelect,
  onDialog,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly selected: TeamRelayConversation | null;
  readonly searchQuery?: string;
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
  const presenceNow = usePresenceClock();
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
  const pings = live.data?.pings ?? {};
  const trimmedQuery = searchQuery.trim();
  const needle = trimmedQuery.toLowerCase();
  const matchesQuery = (text: string) => needle === "" || text.toLowerCase().includes(needle);
  const visible = overview.channels.filter(
    (channel) =>
      channel.member && !channel.archived && matchesQuery(channelTitle(channel, overview)),
  );
  const sections = [
    { id: "channels", title: gt`Channels`, kinds: ["public", "private"], add: "create" as const },
    { id: "dms", title: gt`Direct messages`, kinds: ["dm"], add: "dm" as const },
    { id: "threads", title: gt`Shared threads`, kinds: ["t3_thread"], add: null },
  ] as const;
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const toggleSection = (id: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const confidentialPeers = overview.confidentialPeers.filter((peer) =>
    matchesQuery(displayName(peer.peer, overview.people)),
  );
  const archivedOpen =
    selected?._tag === "group"
      ? overview.channels.find(
          (c) => c.groupId === selected.groupId && c.archived && matchesQuery(c.name),
        )
      : undefined;

  return (
    <nav
      className="flex w-full min-w-0 flex-col gap-4"
      aria-label={gt`Conversations`}
      onKeyDown={moveFocus}
    >
      {trimmedQuery !== "" ? (
        <div className="border-b border-sidebar-border/60 pb-2">
          <button
            type="button"
            data-conversation
            data-sidebar-row="conv:search-all"
            className="flex min-h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-sidebar-foreground text-xs outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            onClick={() => onDialog("search", { initialQuery: trimmedQuery })}
          >
            <SearchIcon aria-hidden className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />
            <span className="min-w-0 flex-1 truncate">
              {gt`Search all messages for "${{ query: trimmedQuery }}"`}
            </span>
            <CornerDownLeftIcon
              aria-hidden
              className="size-3 shrink-0 text-sidebar-muted-foreground"
            />
          </button>
        </div>
      ) : null}
      {sections.map((section) => {
        const channels = visible.filter((channel) =>
          (section.kinds as ReadonlyArray<string>).includes(channel.kind),
        );
        if (channels.length === 0 && (section.add === null || needle !== "")) return null;
        const open = needle !== "" || !collapsed.has(section.id);
        const rows = channels
          .map((channel) => {
            const key = teamRelayConversationKey({ _tag: "group", groupId: channel.groupId });
            return { channel, key, unread: unreadOf(channel, pings[key], key === selectedKey) };
          })
          // A collapsed section keeps the open conversation and anything unread, like Slack.
          .filter((row) => open || row.key === selectedKey || hasUnread(row.unread));
        return (
          <ConversationSection
            key={section.id}
            title={section.title}
            open={open}
            onToggle={needle === "" ? () => toggleSection(section.id) : undefined}
            add={section.add}
            onDialog={onDialog}
          >
            {open && channels.length === 0 ? (
              <SidebarMenu>
                <SidebarMenuItem>
                  <SidebarMenuButton
                    data-conversation
                    variant="utility"
                    onClick={() => onDialog(section.add === "dm" ? "dm" : "browse")}
                  >
                    {section.add === "dm" ? (
                      <SquarePenIcon aria-hidden className="mx-px size-3.5" />
                    ) : (
                      <CompassIcon aria-hidden className="mx-px size-3.5" />
                    )}
                    <span>{section.add === "dm" ? gt`New message` : gt`Browse channels`}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            ) : null}
            <SidebarMenu>
              {rows.map(({ channel, key, unread }) => {
                const splitTarget: PaneTarget = {
                  kind: "messaging-chat",
                  environmentId,
                  conversationKey: key,
                };
                return (
                  <ConversationLink
                    key={key}
                    conversationKey={key}
                    active={key === selectedKey}
                    splitPaneNumber={splitPaneIndexByConvKey.get(key) ?? null}
                    splitTarget={splitTarget}
                    unread={unread}
                    direct={channel.kind === "dm"}
                    icon={
                      channel.kind === "dm" ? (
                        dmIconForChannel(channel, overview, live.data?.presence, presenceNow)
                      ) : channel.kind === "private" ? (
                        <LockIcon aria-hidden />
                      ) : (
                        <HashIcon aria-hidden />
                      )
                    }
                    label={channelTitle(channel, overview)}
                    onClick={onSelect}
                  />
                );
              })}
            </SidebarMenu>
          </ConversationSection>
        );
      })}
      {(overview.confidentialMode || confidentialPeers.length > 0) &&
      (needle === "" || confidentialPeers.length > 0) ? (
        <ConversationSection title={gt`Confidential`} open>
          <SidebarMenu>
            {confidentialPeers.map((peer) => {
              const key = teamRelayConversationKey({ _tag: "confidential", peer: peer.peer });
              const splitTarget: PaneTarget = {
                kind: "messaging-chat",
                environmentId,
                conversationKey: key,
              };
              return (
                <ConversationLink
                  key={key}
                  conversationKey={key}
                  active={key === selectedKey}
                  splitPaneNumber={splitPaneIndexByConvKey.get(key) ?? null}
                  splitTarget={splitTarget}
                  direct
                  unread={unreadOf(
                    { lastActivityAt: peer.lastActivityAt },
                    pings[key],
                    key === selectedKey,
                  )}
                  icon={<LockIcon aria-hidden />}
                  label={displayName(peer.peer, overview.people)}
                  onClick={onSelect}
                />
              );
            })}
          </SidebarMenu>
        </ConversationSection>
      ) : null}
      {archivedOpen ? (
        <ConversationSection title={gt`Archived`} open>
          <SidebarMenu>
            <ConversationLink
              conversationKey={teamRelayConversationKey({
                _tag: "group",
                groupId: archivedOpen.groupId,
              })}
              active
              splitPaneNumber={null}
              splitTarget={{
                kind: "messaging-chat",
                environmentId,
                conversationKey: teamRelayConversationKey({
                  _tag: "group",
                  groupId: archivedOpen.groupId,
                }),
              }}
              unread={{ count: 0, mentions: 0, dot: false }}
              icon={<ArchiveIcon aria-hidden />}
              label={archivedOpen.name}
              onClick={onSelect}
            />
          </SidebarMenu>
        </ConversationSection>
      ) : null}
    </nav>
  );
}

function hasUnread(unread: ReturnType<typeof unreadOf>) {
  return conversationBadge(unread, false).bold;
}

/** A Slack-style section: a caret title that folds it, and an add button shown on hover. */
function ConversationSection({
  title,
  open,
  onToggle,
  add = null,
  onDialog,
  children,
}: {
  readonly title: string;
  readonly open: boolean;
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
    <section aria-label={title} className="group/section grid gap-0.5">
      <div className="flex h-7 items-center gap-1 pr-1">
        {onToggle ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={onToggle}
            className="flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-md px-1 font-medium text-sidebar-muted-foreground text-xs outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <Caret aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{title}</span>
          </button>
        ) : (
          <p className="truncate px-2 font-medium text-sidebar-muted-foreground text-xs">{title}</p>
        )}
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

function ConversationLink({
  conversationKey,
  active,
  splitPaneNumber,
  splitTarget,
  unread,
  direct = false,
  icon,
  label,
  onClick,
}: {
  readonly conversationKey: string;
  readonly active: boolean;
  readonly splitPaneNumber: number | null;
  readonly splitTarget: PaneTarget;
  readonly unread: ReturnType<typeof unreadOf>;
  /** A DM or group DM, which counts every unread message, not only mentions. */
  readonly direct?: boolean;
  readonly icon: ReactNode;
  readonly label: string;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const { bold, pill } = conversationBadge(unread, direct);
  const inUnfocusedSplit = !active && splitPaneNumber !== null;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        data-conversation
        data-sidebar-row={`conv:${conversationKey}`}
        data-in-split-pane={inUnfocusedSplit ? "true" : undefined}
        data-pane-target-key={paneTargetKey(splitTarget)}
        data-unread={bold || undefined}
        aria-description={
          inUnfocusedSplit ? gt`Open in split pane ${{ number: splitPaneNumber }}` : undefined
        }
        variant="tinted"
        isActive={active}
        className={inUnfocusedSplit ? "bg-sidebar-row-selected/55" : undefined}
        render={
          <Link
            to="/messaging/chat"
            search={{ c: conversationKey }}
            {...splitDragSourceProps({ kind: "target", target: splitTarget, title: label })}
            onClick={(event) => {
              if (handleSplitAltClick(event, splitTarget, label)) return;
              onClick();
            }}
            onAuxClick={(event) => {
              handleSplitAuxClick(event, splitTarget, label);
            }}
            onKeyDown={(event) => {
              handleSplitKeyDown(event, splitTarget, label);
            }}
            onContextMenu={(event) => {
              void showSplitContextMenu(event, splitTarget, label);
            }}
          />
        }
      >
        {icon}
        <span className={cn("flex-1 truncate", bold && "font-semibold text-sidebar-foreground")}>
          {label}
        </span>
        {inUnfocusedSplit ? (
          <span
            aria-hidden
            className="rounded bg-sidebar-border/70 px-1 text-2xs tabular-nums text-sidebar-foreground"
          >
            {splitPaneNumber}
          </span>
        ) : null}
        {pill ? (
          <CountPill
            value={pill.value}
            label={
              pill.kind === "mention"
                ? gt`${{ count: pill.value }} mentions`
                : gt`${{ count: pill.value }} unread`
            }
          />
        ) : bold ? (
          <span className="sr-only">{gt`Unread`}</span>
        ) : null}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
