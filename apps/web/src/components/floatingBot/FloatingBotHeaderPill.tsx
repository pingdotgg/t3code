import { useAtomValue } from "@effect/atom-react";
import {
  BOT_ACTIVITY_TURN_ITEM_TAIL,
  resolveBotAgentText,
} from "@t3tools/client-runtime/state/bot";
import type { ThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  FolderCogIcon,
  Maximize2Icon,
  PinIcon,
  SettingsIcon,
  XIcon,
} from "lucide-react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";

import { updateClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { botEnvironmentIdsAtom, botWorkspaceRootAtom } from "../../state/bot";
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

function resolveStatusDotClass(status: ThreadListStatus | null): string {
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

export function FloatingBotHeaderPill({
  threadRef,
  environmentId,
  status,
  expanded,
  pinned,
  draggable,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onLostPointerCapture,
  onDoubleClick,
  onToggleExpanded,
  onTogglePin,
  onOpenMain,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly status: ThreadListStatus | null;
  readonly expanded: boolean;
  readonly pinned: boolean;
  readonly draggable: boolean;
  readonly onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onLostPointerCapture: (event: ReactPointerEvent<HTMLDivElement>) => void;
  readonly onDoubleClick: (event: ReactMouseEvent<HTMLDivElement>) => void;
  readonly onToggleExpanded: () => void;
  readonly onTogglePin: () => void;
  readonly onOpenMain: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const router = useRouter();
  const identities = useEnvironmentIdentities();
  const machines = useEnvironmentMachines();
  const botEnvironmentIds = useAtomValue(botEnvironmentIdsAtom);
  const workspaceRoot = useAtomValue(botWorkspaceRootAtom(environmentId));

  const turnItems = useTimelineVisibleTurnItems(threadRef);
  const tail = turnItems.slice(-BOT_ACTIVITY_TURN_ITEM_TAIL);
  // Emotion metadata comes from send_message dynamic_tool items, so skip per-token live assistant text subscription.
  const { emotion } = resolveBotAgentText(tail, undefined, null);

  const labelOf = (id: EnvironmentId) =>
    identities.find((identity) => identity.environmentId === id)?.label ?? id;
  const machine = labelOf(environmentId);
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
    <div
      data-slot="floating-bot-header"
      data-floating-glass-rect="header"
      data-floating-glass-radius="14"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onLostPointerCapture}
      onDoubleClick={onDoubleClick}
      className={cn(
        "floating-bot-glass-island pointer-events-auto flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 select-none",
        draggable ? "cursor-grab active:cursor-grabbing" : "cursor-default",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          dotClass,
          isAnimatedStatus && "motion-safe:animate-status-pulse",
        )}
      />
      <Menu>
        <MenuTrigger render={<Button size="xs" variant="ghost" className="min-w-0 shrink" />}>
          <EnvironmentMachineIcon aria-hidden kind={machines.get(environmentId) ?? "server"} />
          <span className="max-w-32 truncate text-2xs font-medium">{machine}</span>
          <ChevronDownIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup
            value={environmentId}
            onValueChange={(next: EnvironmentId) =>
              void updateClientSettings({ botEnvironmentId: next })
            }
          >
            {botEnvironmentIds.map((id) => (
              <MenuRadioItem key={id} value={id} closeOnClick>
                <span className="flex items-center gap-2">
                  <EnvironmentMachineIcon aria-hidden kind={machines.get(id) ?? "server"} />
                  <span className="flex-1 truncate">{labelOf(id)}</span>
                  <MenuRadioItemIndicator />
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuItem
            onClick={() =>
              void router.navigate({
                to: "/settings/worktrees",
                search: { machine: environmentId },
                hash: "storage-bot-location",
              })
            }
          >
            <FolderCogIcon aria-hidden />
            <span className="truncate">{workspaceRoot ?? gt`Bot folder`}</span>
          </MenuItem>
          <MenuItem
            onClick={() =>
              void router.navigate({ to: "/settings/connections", hash: "remote-environments" })
            }
          >
            <SettingsIcon aria-hidden />
            {gt`Manage environments`}
          </MenuItem>
        </MenuPopup>
      </Menu>

      <div className="min-w-2 flex-1" aria-hidden />

      <div className="flex shrink-0 items-center gap-0.5">
        <SharedTooltipTrigger
          label={expanded ? gt`Compact height` : gt`Expand height`}
          side="bottom"
          render={
            <Button
              size="icon-xs-pill"
              variant="ghost"
              aria-label={expanded ? gt`Compact height` : gt`Expand height`}
              onClick={onToggleExpanded}
            />
          }
        >
          {expanded ? <ChevronDownIcon /> : <ChevronUpIcon />}
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          label={pinned ? gt`Unpin floating bot` : gt`Pin floating bot`}
          side="bottom"
          render={
            <Button
              size="icon-xs-pill"
              variant={pinned ? "secondary" : "ghost"}
              aria-label={pinned ? gt`Unpin floating bot` : gt`Pin floating bot`}
              aria-pressed={pinned}
              onClick={onTogglePin}
            />
          }
        >
          <PinIcon />
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          label={gt`Open in main window`}
          side="bottom"
          render={
            <Button
              size="icon-xs-pill"
              variant="ghost"
              aria-label={gt`Open in main window`}
              onClick={onOpenMain}
            />
          }
        >
          <Maximize2Icon />
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          label={gt`Close bot`}
          side="bottom"
          render={
            <Button
              size="icon-xs-pill"
              variant="ghost"
              aria-label={gt`Close bot`}
              onClick={onClose}
            />
          }
        >
          <XIcon />
        </SharedTooltipTrigger>
      </div>
    </div>
  );
}
