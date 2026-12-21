import { useAtomValue } from "@effect/atom-react";
import {
  BOT_ACTIVITY_TURN_ITEM_TAIL,
  resolveBotAgentText,
} from "@t3tools/client-runtime/state/bot";
import { deriveBotSyncPresentation } from "@t3tools/client-runtime/state/bot-sync";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  FolderCogIcon,
  Maximize2Icon,
  SettingsIcon,
  XIcon,
} from "lucide-react";
import { type ComponentProps, type ReactNode, useRef } from "react";

import { updateClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { botEnvironmentIdsAtom, botWorkspaceRootAtom } from "../../state/bot";
import { botSync } from "../../state/botSync";
import { useTimelineVisibleTurnItems } from "../../state/entities";
import { useEnvironmentIdentities, useEnvironmentMachines } from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { botEmotionDotClass } from "../chat/BotEmotionDot";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** The pointer handlers that make a dock's bare surface move the panel. */
export type FloatingBotDockDragHandlers = Pick<
  ComponentProps<"div">,
  | "onPointerDown"
  | "onPointerMove"
  | "onPointerUp"
  | "onPointerCancel"
  | "onLostPointerCapture"
  | "onDoubleClick"
>;

export const FLOATING_BOT_DOCK_DRAG_CLASS = "cursor-grab active:cursor-grabbing";
/** A dock control's menu opens above the whole dock, so it never covers the text field. */
export const FLOATING_BOT_DOCK_SELECTOR = "[data-floating-glass-rect='composer']";

export function resolveStatusDotClass(status: ThreadListStatus | null): string {
  switch (status) {
    case "offline":
      return "bg-muted-foreground/50";
    case "connecting":
    case "reconnecting":
    case "waiting":
    case "approval":
      return "bg-warning";
    case "working":
    case "preparing":
      return "bg-info";
    case "input":
    case "action":
    case "request":
      return "bg-primary";
    case "failed":
    case "limited":
      return "bg-error";
    default:
      return "bg-success";
  }
}

/** The bot's status and machine, opening the machine switch and the panel's own actions. */
export function FloatingBotMenu({
  threadRef,
  environmentId,
  status,
  expanded,
  onToggleExpanded,
  onOpenMain,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly status: ThreadListStatus | null;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly onOpenMain: () => void;
}) {
  const gt = useGT();
  const router = useRouter();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const identities = useEnvironmentIdentities();
  const machines = useEnvironmentMachines();
  const botEnvironmentIds = useAtomValue(botEnvironmentIdsAtom);
  const workspaceRoot = useAtomValue(botWorkspaceRootAtom(environmentId));
  const syncStatus = useAtomValue(botSync.statusValueAtom(environmentId));
  const syncPresentation = deriveBotSyncPresentation(syncStatus);

  const turnItems = useTimelineVisibleTurnItems(threadRef);
  const tail = turnItems.slice(-BOT_ACTIVITY_TURN_ITEM_TAIL);
  // Emotion metadata comes from send_message dynamic_tool items, so skip per-token live assistant text subscription.
  const { emotion } = resolveBotAgentText(tail, undefined, null);

  const labelOf = (id: EnvironmentId) =>
    identities.find((identity) => identity.environmentId === id)?.label ?? id;
  const isAnimatedStatus =
    status === "working" ||
    status === "preparing" ||
    status === "connecting" ||
    status === "reconnecting";
  const dotClass =
    emotion !== null &&
    (status === null || status === "ready" || status === "working" || status === "preparing")
      ? botEmotionDotClass(emotion)
      : resolveStatusDotClass(status);

  return (
    <Menu>
      <MenuTrigger
        render={<Button ref={triggerRef} size="xs" variant="ghost" className="min-w-0 shrink" />}
      >
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            dotClass,
            isAnimatedStatus && "motion-safe:animate-status-pulse",
          )}
        />
        <span className="truncate text-2xs text-muted-foreground">{labelOf(environmentId)}</span>
        {syncPresentation?.prominent ? (
          <AlertTriangleIcon
            aria-label={
              syncPresentation.kind === "off" ? gt`Sync off` : gt`Bot sync needs attention`
            }
            className={cn(
              "size-3 shrink-0",
              syncPresentation.tone === "error"
                ? "text-destructive-foreground"
                : "text-warning-foreground",
            )}
          />
        ) : null}
        <ChevronDownIcon aria-hidden className="size-2.5 shrink-0 text-muted-foreground" />
      </MenuTrigger>
      <MenuPopup
        side="top"
        align="start"
        anchor={() => triggerRef.current?.closest(FLOATING_BOT_DOCK_SELECTOR) ?? null}
      >
        <MenuRadioGroup
          value={environmentId}
          onValueChange={(next: EnvironmentId) =>
            void updateClientSettings({ botEnvironmentId: next })
          }
        >
          {botEnvironmentIds.map((id) => (
            <MenuRadioItem key={id} value={id} closeOnClick>
              <span className="flex items-center gap-2">
                <EnvironmentMachineIcon
                  aria-hidden
                  kind={machines.get(id) ?? "server"}
                  className="size-3.5"
                />
                <span className="flex-1 truncate text-xs">{labelOf(id)}</span>
                <MenuRadioItemIndicator />
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        <MenuSeparator />
        {syncPresentation !== null ? (
          <MenuItem onClick={onOpenMain}>
            <AlertTriangleIcon
              aria-hidden
              className={cn(
                "size-3.5",
                syncPresentation.tone === "error"
                  ? "text-destructive-foreground"
                  : syncPresentation.tone === "warning"
                    ? "text-warning-foreground"
                    : "text-muted-foreground",
              )}
            />
            <span className="truncate text-xs">
              {syncPresentation.kind === "off"
                ? gt`Sync off · Open in main window`
                : syncPresentation.kind === "failover-off"
                  ? syncStatus?.role === null
                    ? gt`Auto-switch off · Open in main window`
                    : gt`Bot sync: Manual switch only`
                  : syncPresentation.kind === "fencing"
                    ? gt`Bot sync: Checking status…`
                    : syncPresentation.kind === "peer-offline"
                      ? syncStatus?.role === "standby"
                        ? gt`Bot sync: Running machine offline`
                        : gt`Bot sync: Backup offline`
                      : syncPresentation.kind === "error"
                        ? gt`Bot sync: Sync error`
                        : syncPresentation.kind === "stale"
                          ? gt`Bot sync: Sync delayed`
                          : syncPresentation.kind === "failover-active"
                            ? gt`Bot sync: Running as backup`
                            : syncPresentation.kind === "healthy-primary"
                              ? gt`Bot sync: Running here`
                              : gt`Bot sync: Backup ready`}
            </span>
          </MenuItem>
        ) : null}
        <MenuItem
          onClick={() =>
            void router.navigate({
              to: "/settings/worktrees",
              search: { machine: environmentId },
              hash: "storage-bot-location",
            })
          }
        >
          <FolderCogIcon aria-hidden className="size-3.5" />
          <span className="truncate text-xs">{workspaceRoot ?? gt`Bot folder`}</span>
        </MenuItem>
        <MenuItem
          onClick={() =>
            void router.navigate({ to: "/settings/connections", hash: "remote-environments" })
          }
        >
          <SettingsIcon aria-hidden className="size-3.5" />
          <span className="text-xs">{gt`Manage environments`}</span>
        </MenuItem>
        <MenuSeparator />
        <MenuItem onClick={onToggleExpanded}>
          {expanded ? (
            <ChevronDownIcon aria-hidden className="size-3.5" />
          ) : (
            <ChevronUpIcon aria-hidden className="size-3.5" />
          )}
          <span className="text-xs">{expanded ? gt`Compact height` : gt`Expand height`}</span>
        </MenuItem>
        <MenuItem onClick={onOpenMain}>
          <Maximize2Icon aria-hidden className="size-3.5" />
          <span className="text-xs">{gt`Open in main window`}</span>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

export function FloatingBotCloseButton({
  onClose,
  tooltipSide,
}: {
  readonly onClose: () => void;
  readonly tooltipSide?: ComponentProps<typeof SharedTooltipTrigger>["side"];
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      label={gt`Close bot`}
      side={tooltipSide}
      render={
        <Button size="icon-xs-pill" variant="ghost" aria-label={gt`Close bot`} onClick={onClose} />
      }
    >
      <XIcon />
    </SharedTooltipTrigger>
  );
}

/** The dock of a panel that has no conversation to type into yet. */
export function FloatingBotDockBar({
  draggable,
  dragHandlers,
  menu,
  workToggle,
  closeButton,
}: {
  readonly draggable: boolean;
  readonly dragHandlers: FloatingBotDockDragHandlers;
  readonly menu: ReactNode;
  readonly workToggle?: ReactNode;
  readonly closeButton: ReactNode;
}) {
  return (
    <div
      data-slot="floating-bot-dock"
      data-floating-glass-rect="composer"
      data-floating-glass-radius="20"
      {...dragHandlers}
      className={cn(
        "floating-bot-glass-island pointer-events-auto flex shrink-0 items-center gap-1.5 rounded-3xl px-2.5 py-2",
        draggable && FLOATING_BOT_DOCK_DRAG_CLASS,
      )}
    >
      {closeButton}
      {menu}
      <div className="min-w-4 flex-1" aria-hidden />
      {workToggle}
    </div>
  );
}
