import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  type BotWorkersBoard,
  type BotGroups,
  botWorkersBoard,
} from "@t3tools/client-runtime/state/thread-grouping";
import type { ContextMenuSource, ScopedThreadRef } from "@t3tools/contracts";
import { part, plural, T, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { useScratchProject } from "~/hooks/useScratchProject";
import { cn } from "~/lib/utils";
import { botFilesEnvironment } from "~/state/botFiles";
import { BotAvatar } from "../bot/BotAvatar";
import { type BotAvatarState, botLiveMomentMs, resolveBotStatus } from "../bot/botStatus";
import { openNewBotDialog } from "../chat/NewBotDialog";
import { Badge } from "../ui/badge";
import { ThreadRenameInput } from "./SidebarThreadRow";

// Long enough for a state change to read as the Bot reacting, short enough not to keep painting.
// Now and then each avatar comes alive for a moment, then settles; never a running loop.
const FIDGET_EVERY_MS = 7000;
const FIDGET_SPREAD_MS = 4000;
const jitter = (maxMs: number) => Math.random() * maxMs;

type ThreadContextMenuHandler = (
  threadRef: ScopedThreadRef,
  position: { x: number; y: number },
  source: ContextMenuSource,
) => void;

const ROW_CLASS =
  "flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** The sidebar's one inline rename, shared with thread rows. */
export interface SidebarRename {
  readonly threadKey: string | null;
  readonly title: string;
  readonly onTitleChange: (title: string) => void;
  readonly onCommit: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onCancel: () => void;
}

/** A Bot's avatar reacts to a state change, and now and then fidgets; never a running loop. */
function useLiveAvatar(state: BotAvatarState) {
  const [hovered, setHovered] = useState(false);
  const [shownState, setShownState] = useState(state);
  const [reactingTo, setReactingTo] = useState<BotAvatarState | null>(null);
  if (shownState !== state) {
    setShownState(state);
    setReactingTo(state);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer ends the avatar's short live reaction to a state change
  useEffect(() => {
    if (reactingTo === null) return;
    const timer = setTimeout(() => setReactingTo(null), botLiveMomentMs(reactingTo));
    return () => clearTimeout(timer);
  }, [reactingTo]);
  const [fidgeting, setFidgeting] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer chain wakes the avatar briefly every few seconds
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const rest = () => {
      timer = setTimeout(wake, FIDGET_EVERY_MS + jitter(FIDGET_SPREAD_MS));
    };
    const wake = () => {
      if (document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) {
        rest();
        return;
      }
      setFidgeting(true);
      timer = setTimeout(() => {
        setFidgeting(false);
        rest();
      }, botLiveMomentMs(state));
    };
    // A random first wait spreads the Bots so they rarely move together.
    timer = setTimeout(wake, jitter(FIDGET_EVERY_MS + FIDGET_SPREAD_MS));
    return () => clearTimeout(timer);
  }, [state]);
  return {
    live: hovered || reactingTo !== null || fidgeting,
    onPointerEnter: () => setHovered(true),
    onPointerLeave: () => setHovered(false),
  };
}

interface BotEntryProps {
  bot: EnvironmentThreadShell;
  board: BotWorkersBoard<EnvironmentThreadShell>;
  isActive: boolean;
  rename: SidebarRename;
  onNavigate: (threadRef: ScopedThreadRef) => void;
  onContextMenu: ThreadContextMenuHandler;
}

const openContextMenu =
  (props: BotEntryProps, threadRef: ScopedThreadRef) =>
  (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    props.onContextMenu(
      threadRef,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
  };

/** A pinned Bot: its avatar large, its name below, side by side with the other pinned Bots. */
function PinnedBotTile(props: BotEntryProps) {
  const gt = useGT();
  const threadRef = scopeThreadRef(props.bot.environmentId, props.bot.id);
  const status = resolveBotStatus(props.bot, props.board);
  const { live, onPointerEnter, onPointerLeave } = useLiveAvatar(status.state);
  return (
    <li className="w-16">
      <button
        type="button"
        aria-current={props.isActive ? "page" : undefined}
        aria-label={props.bot.title}
        onClick={() => props.onNavigate(threadRef)}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onContextMenu={openContextMenu(props, threadRef)}
        className={cn(
          "flex w-full flex-col items-center gap-1 rounded-lg px-1 pt-1.5 pb-1 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive ? "bg-sidebar-row-active" : "hover:bg-sidebar-row-hover",
        )}
      >
        <span className="relative">
          <BotAvatar
            threadId={props.bot.id}
            choice={props.bot.botConfig?.avatar}
            state={status.state}
            mood={status.mood}
            size={36}
            live={live}
          />
          {status.needsYou > 0 ? (
            <span
              role="img"
              aria-label={gt`Needs you`}
              className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-warning ring-2 ring-sidebar"
            />
          ) : null}
          {status.unread ? (
            <span
              role="img"
              aria-label={gt`Unread`}
              className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-primary ring-2 ring-sidebar"
            />
          ) : null}
        </span>
        <span className="w-full truncate text-center text-2xs text-sidebar-foreground">
          {props.bot.title}
        </span>
      </button>
    </li>
  );
}

function BotRow(props: BotEntryProps) {
  const gt = useGT();
  const threadRef = scopeThreadRef(props.bot.environmentId, props.bot.id);
  const status = resolveBotStatus(props.bot, props.board);
  const { live, onPointerEnter, onPointerLeave } = useLiveAvatar(status.state);
  const avatar = (
    <BotAvatar
      threadId={props.bot.id}
      choice={props.bot.botConfig?.avatar}
      state={status.state}
      mood={status.mood}
      size={20}
      live={live}
    />
  );
  // An input cannot sit inside the row's button, so renaming swaps the row for a plain one.
  if (props.rename.threadKey === scopedThreadKey(threadRef)) {
    return (
      <li>
        <div className={cn(ROW_CLASS, "bg-sidebar-row-active text-sidebar-foreground")}>
          {avatar}
          <ThreadRenameInput
            title={props.rename.title}
            onTitleChange={props.rename.onTitleChange}
            onCommit={() => props.rename.onCommit(threadRef, props.rename.title)}
            onCancel={props.rename.onCancel}
          />
        </div>
      </li>
    );
  }
  return (
    <li>
      <button
        type="button"
        aria-current={props.isActive ? "page" : undefined}
        onClick={() => props.onNavigate(threadRef)}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onContextMenu={openContextMenu(props, threadRef)}
        className={cn(
          ROW_CLASS,
          props.isActive
            ? "bg-sidebar-row-active text-sidebar-foreground"
            : "text-sidebar-foreground hover:bg-sidebar-row-hover",
        )}
      >
        {avatar}
        <span className="min-w-0 flex-1 truncate">{props.bot.title}</span>
        {status.needsYou > 0 ? (
          <Badge variant="warning" size="sm">
            {gt`${plural({ count: status.needsYou }, { "=1": "Needs you", other: part`${{ count: status.needsYou }} need you` })}`}
          </Badge>
        ) : status.state === "blocked" ? (
          <span className="shrink-0 text-2xs text-destructive-foreground">
            <T>Stopped</T>
          </span>
        ) : status.state === "working" || status.state === "thinking" ? (
          <span className="shrink-0 text-2xs text-sidebar-muted-foreground">
            <T>Working</T>
          </span>
        ) : null}
        {status.unread ? (
          <span
            role="img"
            aria-label={gt`Unread`}
            className="size-2 shrink-0 rounded-full bg-primary"
          />
        ) : null}
      </button>
    </li>
  );
}

function NewBotRow() {
  const { scratchEnvironmentId } = useScratchProject();
  const environmentId = scratchEnvironmentId(null);
  const canCreate = useAtomValue(botFilesEnvironment.create.permissionAtom(environmentId));
  if (environmentId === null || !canCreate) return null;
  return (
    <li>
      <button
        type="button"
        onClick={() => openNewBotDialog(environmentId)}
        className={cn(
          ROW_CLASS,
          "h-7 text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )}
      >
        <PlusIcon aria-hidden className="mx-0.5 size-4 shrink-0" />
        <T>New Bot</T>
      </button>
    </li>
  );
}

/**
 * Bots sit above the thread list as their own rows; their workers live on the Bot's page. Pinned
 * Bots come first, as avatars side by side.
 */
export interface BotBlockProps {
  botGroups: BotGroups<EnvironmentThreadShell>;
  routeThreadKey: string | null;
  rename: SidebarRename;
  onNavigate: (threadRef: ScopedThreadRef) => void;
  onContextMenu: ThreadContextMenuHandler;
}

export function SidebarBotBlock(props: BotBlockProps) {
  const gt = useGT();
  const entry = (bot: EnvironmentThreadShell): BotEntryProps & { key: string } => {
    const key = scopedThreadKey(scopeThreadRef(bot.environmentId, bot.id));
    const board = botWorkersBoard(props.botGroups, key);
    const routeKey = props.routeThreadKey;
    // A worker thread opens inside its Bot, so the Bot stays current there.
    const isActive =
      routeKey !== null &&
      (routeKey === key ||
        [...board.needsYou, ...board.working, ...board.done].some(
          (member) => scopedThreadKey(scopeThreadRef(member.environmentId, member.id)) === routeKey,
        ));
    return {
      key,
      bot,
      board,
      isActive,
      rename: props.rename,
      onNavigate: props.onNavigate,
      onContextMenu: props.onContextMenu,
    };
  };
  const pinned = props.botGroups.bots.filter((bot) => bot.pinnedAt != null);
  const rest = props.botGroups.bots.filter((bot) => bot.pinnedAt == null);
  return (
    <div className="mb-2">
      {pinned.length === 0 ? null : (
        <ul
          aria-label={gt`Pinned Bots`}
          className="mb-1 flex flex-wrap justify-center gap-x-1 gap-y-1.5 px-1"
        >
          {pinned.map((bot) => {
            const { key, ...tile } = entry(bot);
            return <PinnedBotTile key={key} {...tile} />;
          })}
        </ul>
      )}
      <ul aria-label={gt`Bots`} className="flex flex-col gap-px">
        {rest.map((bot) => {
          const { key, ...row } = entry(bot);
          return <BotRow key={key} {...row} />;
        })}
        <NewBotRow />
      </ul>
    </div>
  );
}
