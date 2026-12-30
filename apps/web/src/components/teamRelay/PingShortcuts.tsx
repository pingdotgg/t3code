import { usePingLaterSync } from "./ping/PingLaterSync";
import {
  draftId,
  type PingActivity,
  type PingDestination,
} from "@t3tools/client-runtime/state/ping-sidebar";
import type { MessagingConversationRow } from "@t3tools/client-runtime/state/team-relay-messaging";
import { sharedThreadRows } from "@t3tools/client-runtime/state/team-relay-shared-threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ArrowLeftIcon,
  AtSignIcon,
  BookmarkIcon,
  BookmarkMinusIcon,
  BookUserIcon,
  BotIcon,
  CompassIcon,
  InboxIcon,
  MessageSquareTextIcon,
  SendIcon,
  UsersIcon,
} from "lucide-react";
import { useServerConfigs } from "~/state/entities";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { pingViewsOn, type PingShortcut } from "./ping/pingViews";
import { useSavedMessages } from "./usePingSidebar";

export type PingView = PingShortcut | "agents" | null;

export function PingShortcuts({
  environmentId,
  scope,
  view,
  setView,
  rows,
  overview,
  activity,
  recent,
  unread,
  mentions,
  onDialog,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: string;
  readonly view: PingView;
  readonly setView: (view: PingView) => void;
  readonly rows: readonly MessagingConversationRow[];
  readonly overview: TeamRelayChatOverview;
  readonly activity: PingActivity;
  readonly recent: ReturnType<PingActivity["read"]>;
  readonly unread: number;
  readonly mentions: number;
  readonly onDialog: (dialog: "dm" | "browse") => void;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const { saved, toggleSaved, local } = useSavedMessages(scope, environmentId);
  usePingLaterSync({ environmentId, scope, activity, local });
  const { replaced } = pingViewsOn(useServerConfigs().get(environmentId));
  const shortcuts = [
    { id: "unread", label: gt`Unreads`, icon: InboxIcon, count: unread },
    { id: "threads", label: gt`Threads`, icon: MessageSquareTextIcon, count: 0 },
    { id: "drafts", label: gt`Drafts & sent`, icon: SendIcon, count: recent.drafts.length },
    { id: "saved", label: gt`Saved`, icon: BookmarkIcon, count: 0 },
  ] as const;
  if (!view)
    return (
      <div className="border-b border-sidebar-border/60 pb-2">
        <SidebarMenu compact>
          {shortcuts.map(({ id, label, icon: Icon, count }) =>
            replaced.has(id) ? null : (
              <SidebarMenuItem key={id}>
                <SidebarMenuButton size="shortcut" variant="tinted" onClick={() => setView(id)}>
                  <Icon />
                  <span className="flex-1">{label}</span>
                  {count ? (
                    <span className="text-xs font-semibold tabular-nums text-sidebar-foreground">
                      {count}
                    </span>
                  ) : null}
                </SidebarMenuButton>
              </SidebarMenuItem>
            ),
          )}
          <SidebarMenuItem>
            <Menu>
              <MenuTrigger render={<SidebarMenuButton size="shortcut" variant="tinted" />}>
                <BookUserIcon />
                {gt`Directories`}
              </MenuTrigger>
              <MenuPopup align="start">
                <MenuItem onClick={() => onDialog("dm")}>
                  <UsersIcon />
                  {gt`People and bots`}
                </MenuItem>
                <MenuItem onClick={() => onDialog("browse")}>
                  <CompassIcon />
                  {gt`Browse channels`}
                </MenuItem>
              </MenuPopup>
            </Menu>
          </SidebarMenuItem>
          <SidebarMenuItem>
            <SidebarMenuButton size="shortcut" variant="tinted" onClick={() => setView("agents")}>
              <BotIcon />
              {gt`Agent sessions`}
            </SidebarMenuButton>
          </SidebarMenuItem>
          {mentions && !replaced.has("mentions") ? (
            <SidebarMenuItem>
              <SidebarMenuButton
                size="shortcut"
                variant="tinted"
                onClick={() => setView("mentions")}
              >
                <AtSignIcon />
                <span className="flex-1 font-semibold text-sidebar-foreground">{gt`Unread mentions`}</span>
                <span className="rounded-full bg-primary px-1.5 text-xs font-semibold tabular-nums text-primary-foreground">
                  {mentions}
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ) : null}
        </SidebarMenu>
      </div>
    );
  const titles = new Map(
    rows.map((row) => [
      row.key,
      row.kind === "public" || row.kind === "private" ? "#" + row.title : row.title,
    ]),
  );
  const groups: { name: string; entries: readonly PingDestination[]; empty: string }[] = [];
  if (view === "threads")
    groups.push({
      name: gt`Threads`,
      entries: recent.threads,
      empty: gt`Threads you open in this session appear here.`,
    });
  if (view === "agents") {
    const sessions = sharedThreadRows(overview);
    for (const session of sessions) titles.set(session.key, session.title);
    groups.push({
      name: gt`Agent sessions`,
      entries: sessions,
      empty: gt`No shared agent sessions yet.`,
    });
  }
  if (view === "drafts") {
    groups.push(
      { name: gt`Drafts`, entries: recent.drafts, empty: gt`No unsent messages.` },
      {
        name: gt`Sent this session`,
        entries: recent.sent,
        empty: gt`No messages sent this session.`,
      },
    );
  }
  if (view === "saved")
    groups.push({
      name: gt`Saved`,
      entries: saved.map((item) => ({
        key: item.conversationKey,
        messageId: item.messageId,
        excerpt: item.excerpt,
      })),
      empty: gt`Choose “Save for later” from a message menu to keep it here.`,
    });
  return (
    <>
      <div className="border-b border-sidebar-border/60 pb-2">
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton onClick={() => setView(null)}>
              <ArrowLeftIcon />
              {gt`All conversations`}
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </div>
      {view === "unread" || view === "mentions" ? (
        <h2 className="px-2 text-sm font-semibold">
          {view === "unread" ? gt`Unreads` : gt`Unread mentions`}
        </h2>
      ) : null}
      {groups.map(({ name, entries, empty }) => {
        const available = entries.filter((entry) => titles.has(entry.key));
        return (
          <section key={name} aria-label={name}>
            <h2 className="px-2 py-1 text-sm font-semibold">{name}</h2>
            {!available.length ? (
              <p className="px-2 py-1 text-sm text-sidebar-muted-foreground">{empty}</p>
            ) : null}
            {available.map((entry) => {
              const draft = activity.drafts.get(draftId(entry.key, entry.rootId));
              const excerpt = entry.key.startsWith("c:")
                ? undefined
                : (entry.excerpt ?? draft?.text);
              const bookmark =
                view === "saved"
                  ? saved.find((item) => item.messageId === entry.messageId)
                  : undefined;
              return (
                <div
                  key={entry.sentId ?? draftId(entry.key, entry.messageId ?? entry.rootId)}
                  className="flex items-center"
                >
                  <Link
                    to="/ping/chat"
                    search={{
                      c: entry.key,
                      ...(entry.messageId
                        ? { m: entry.messageId }
                        : entry.rootId
                          ? { m: entry.rootId, thread: true }
                          : {}),
                    }}
                    onClick={onSelect}
                    data-conversation
                    className="flex min-w-0 flex-1 flex-col rounded-md px-2 py-1.5 text-sm hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <span className="truncate">{titles.get(entry.key)}</span>
                    {excerpt ? (
                      <span className="truncate text-xs text-sidebar-muted-foreground">
                        {excerpt}
                      </span>
                    ) : null}
                  </Link>
                  {bookmark ? (
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`Remove from saved`}
                      onClick={() => toggleSaved(bookmark)}
                    >
                      <BookmarkMinusIcon />
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </section>
        );
      })}
    </>
  );
}
