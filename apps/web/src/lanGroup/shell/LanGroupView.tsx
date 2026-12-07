import type { LanGroupId, LanGroupMessageId, LanGroupTaskId } from "@t3tools/contracts";
import {
  MessagesSquareIcon,
  SettingsIcon,
  SquareKanbanIcon,
  UserRoundIcon,
  WifiOffIcon,
} from "lucide-react";
import { T, useGT } from "gt-react";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";

import { Alert, AlertDescription, AlertTitle } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import { LanGroupBoardTab } from "../board/LanGroupBoardTab";
import { LanGroupTodoBar } from "../board/LanGroupTodoBar";
import type { LanGroupViewState } from "../client/reduce";
import { LanGroupChat } from "./LanGroupChat";
import { LanGroupMembersPanel } from "./LanGroupMembersPanel";
import { LanGroupSettingsTab } from "./LanGroupSettingsTab";
import {
  clearMessageFocus,
  holdViewedGroup,
  readMessageFocus,
  subscribeMessageFocus,
} from "./mentionAlerts";
import { memberName } from "./names";

type LanGroupTab = "chat" | "board" | "settings";

/** Where the group page runs: the app (with its own server) or a browser on the group port. */
export type LanGroupSurface = "app" | "browser";

export function LanGroupNotice({
  title,
  detail,
  action,
}: {
  readonly title: string;
  readonly detail?: string;
  readonly action?: ReactNode;
}) {
  return (
    <div className="m-auto flex max-w-sm flex-col items-center gap-2 p-6 text-center">
      <p className="text-sm font-medium">{title}</p>
      {detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}
      {action}
    </div>
  );
}

function TabButton({
  selected,
  onSelect,
  icon,
  children,
}: {
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly icon: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onSelect}
      className={cn(
        "flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-sm text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [&_svg]:size-4",
        selected && "bg-secondary font-medium text-foreground",
      )}
    >
      {icon}
      {children}
    </button>
  );
}

/**
 * The group page under its title bar: 聊天 / 群看板 / 设置与邀请, a banner while the link to the
 * owner's computer is down, and what is left once I am removed.
 */
export function LanGroupView({
  groupId,
  view,
  surface,
  onLeave,
}: {
  readonly groupId: LanGroupId;
  readonly view: LanGroupViewState;
  readonly surface: LanGroupSurface;
  /** The app's way out of a group this person was removed from or leaves. */
  readonly onLeave?: () => void;
}) {
  const gt = useGT();
  const [tab, setTab] = useState<LanGroupTab>("chat");
  const [selectedTaskId, setSelectedTaskId] = useState<LanGroupTaskId | null>(null);
  // A message asked for from a notification: open the chat at it, once per request.
  const focusRequest = useSyncExternalStore(subscribeMessageFocus, readMessageFocus, () => null);
  const [focus, setFocus] = useState<{ messageId: LanGroupMessageId; token: number } | null>(null);
  if (
    focusRequest !== null &&
    focusRequest.groupId === groupId &&
    focusRequest.token !== focus?.token
  ) {
    setFocus({ messageId: focusRequest.messageId, token: focusRequest.token });
    setTab("chat");
  }
  const focusToken = focus?.token ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the notification store this page took its request
  useEffect(() => {
    if (focusToken !== null) clearMessageFocus(focusToken);
  }, [focusToken]);
  const snapshot = view.snapshot;
  const groupName = snapshot?.group.name ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the window title names the open group; the app leaves it to this page
  useEffect(() => {
    if (groupName !== null) document.title = groupName;
  }, [groupName]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the message alerts this group is on screen, whichever tab
  useEffect(() => holdViewedGroup(groupId), [groupId]);

  if (view.removed) {
    return (
      <LanGroupNotice
        title={gt("You were removed from this group")}
        detail={gt("The group owner removed you. Ask them for a new invite link to come back.")}
        action={
          onLeave ? (
            <Button size="sm" variant="outline" onClick={onLeave}>
              <T>Remove it from my list</T>
            </Button>
          ) : null
        }
      />
    );
  }
  if (snapshot === null) {
    return view.connection === "offline" ? (
      <LanGroupNotice
        title={gt("Can't reach the group")}
        detail={gt(
          "The group owner's computer may be asleep or off the network. This page retries on its own.",
        )}
      />
    ) : (
      <LanGroupNotice title={gt("Connecting to the group…")} />
    );
  }

  const isOwner = snapshot.me === snapshot.group.ownerMemberId;
  const openTask = (taskId: LanGroupTaskId) => {
    setSelectedTaskId(taskId);
    setTab("board");
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-4">
        <div
          role="tablist"
          aria-label={gt("Group page")}
          className="flex min-w-0 items-center gap-1"
        >
          <TabButton
            selected={tab === "chat"}
            onSelect={() => setTab("chat")}
            icon={<MessagesSquareIcon />}
          >
            <T context="LAN group tab with the messages">Chat</T>
          </TabButton>
          <TabButton
            selected={tab === "board"}
            onSelect={() => setTab("board")}
            icon={<SquareKanbanIcon />}
          >
            <T context="LAN group tab with the group's task board">Group board</T>
          </TabButton>
          <TabButton
            selected={tab === "settings"}
            onSelect={() => setTab("settings")}
            icon={<SettingsIcon />}
          >
            <T context="LAN group tab with settings and the invite link">Settings & invite</T>
          </TabButton>
        </div>
        <span className="ms-auto hidden min-w-0 items-center gap-1.5 truncate text-xs text-muted-foreground sm:flex">
          <UserRoundIcon aria-hidden className="size-3.5 shrink-0" />
          {isOwner
            ? gt("{name} · Owner", { name: memberName(snapshot.members, snapshot.me) })
            : gt("{name} · Member", { name: memberName(snapshot.members, snapshot.me) })}
        </span>
      </div>
      {view.connection !== "connected" ? (
        <div className="shrink-0 px-4 pt-3">
          <Alert variant="warning">
            <WifiOffIcon />
            <AlertTitle>
              {view.connection === "offline"
                ? gt("Can't reach the group owner's computer")
                : gt("Reconnecting to the group…")}
            </AlertTitle>
            <AlertDescription>
              <T>What you see may be out of date. Messages catch up once the connection is back.</T>
            </AlertDescription>
          </Alert>
        </div>
      ) : null}
      <LanGroupTodoBar groupId={groupId} snapshot={snapshot} onOpenTask={openTask} />
      {tab === "chat" ? (
        <div className="flex min-h-0 flex-1">
          <LanGroupChat
            groupId={groupId}
            view={view}
            snapshot={snapshot}
            focus={focus}
            onOpenTask={openTask}
          />
          <LanGroupMembersPanel snapshot={snapshot} onOpenTask={openTask} />
        </div>
      ) : tab === "board" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <LanGroupBoardTab
            groupId={groupId}
            view={view}
            selectedTaskId={selectedTaskId}
            onSelectTask={setSelectedTaskId}
          />
        </div>
      ) : (
        <LanGroupSettingsTab
          groupId={groupId}
          snapshot={snapshot}
          surface={surface}
          {...(onLeave ? { onLeave } : {})}
        />
      )}
    </div>
  );
}
