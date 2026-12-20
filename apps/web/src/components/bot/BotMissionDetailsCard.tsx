import {
  DEFAULT_BOT_ACTIVITY_WINDOW,
  type ClientSettings,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { SlidersHorizontalIcon } from "lucide-react";
import {
  useState,
  type ComponentProps,
  type MouseEventHandler,
  type ReactNode,
  type RefObject,
} from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import type { TaskListPlan } from "../../session-logic";
import { useServerConfigs } from "../../state/entities";
import { ThreadDetailsBlocks } from "../chat/ThreadDetailsBlocks";
import { ThreadDetailsCard } from "../chat/ThreadDetailsCard";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsMachineLoad } from "../chat/ThreadDetailsMachineLoad";
import { ThreadDetailsTasks } from "../chat/ThreadDetailsTasks";
import { ThreadRelationshipsPanel } from "../chat/ThreadRelationshipsControl";
import { THREAD_DETAILS_CARD_GAP } from "../chat/threadDetailsCardLayout";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { Menu, MenuPopup } from "../ui/menu";
import { Popover, PopoverCreateHandle, PopoverPopup } from "../ui/popover";
import { ScrollArea } from "../ui/scroll-area";
import { BotDetailsItemsMenuItems } from "./BotDetailsItemsMenu";
import {
  BOT_DETAILS_BLOCKS,
  BOT_DETAILS_ITEMS,
  moveBotDetailsBlock,
  resolveBotDetailsOrder,
  resolveBotDetailsVisibility,
  type BotDetailsItemId,
} from "./botDetailsItems";
import { BotMemoryInstructionsPanel, type BotMemoryTab } from "./BotMemoryInstructionsPanel";
import {
  BotMissionPanel,
  type BotMissionPanelRuntime,
  type BotMissionPanelTab,
} from "./BotMissionPanel";
import { BotSettingsPanel } from "./BotSettingsPanel";

export type BotMissionDetailsView = "mission" | "memory" | "settings";

const MISSION_GROUPED_IDS: ReadonlyArray<BotDetailsItemId> = ["inbox", "supervisedThreads"];

export interface BotMissionDetailsState {
  readonly runtime: BotMissionPanelRuntime;
  readonly view: BotMissionDetailsView;
  readonly missionTab: BotMissionPanelTab;
  readonly memoryTab: BotMemoryTab;
  readonly onViewChange: (view: BotMissionDetailsView) => void;
  readonly onMissionTabChange: (tab: BotMissionPanelTab) => void;
  readonly onMemoryTabChange: (tab: BotMemoryTab) => void;
}

function shouldOpenCardContextMenu(event: Parameters<MouseEventHandler<HTMLDivElement>>[0]) {
  const target = event.target;
  const selection = event.currentTarget.ownerDocument.getSelection();
  return (
    target instanceof Element &&
    event.currentTarget.contains(target) &&
    !target.closest("input, textarea, [contenteditable], a[href]") &&
    !(
      selection &&
      !selection.isCollapsed &&
      (event.currentTarget.contains(selection.anchorNode) ||
        event.currentTarget.contains(selection.focusNode))
    )
  );
}

function BotMissionDetailsBody({
  environmentId,
  threadId,
  taskList,
  density = "full",
  details,
  onHandoffStarted,
  onOpenCustomizeMenu,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | undefined;
  readonly taskList?: TaskListPlan | null | undefined;
  readonly density?: "full" | "compact" | "essential";
  readonly details: BotMissionDetailsState;
  readonly onHandoffStarted?: (() => void) | undefined;
  readonly onOpenCustomizeMenu?: ((position: { x: number; y: number }) => void) | undefined;
}) {
  const gt = useGT();
  const visible = useClientSettings(resolveBotDetailsVisibility);
  const order = useClientSettings(resolveBotDetailsOrder);
  const serverConfig = useServerConfigs().get(environmentId);
  const showMemory = visible.memory;
  const showInstructions = visible.instructions;
  const showMemoryEntry = showMemory || showInstructions;

  if (details.view === "memory" && showMemoryEntry) {
    return (
      <BotMemoryInstructionsPanel
        environmentId={environmentId}
        activeTab={details.memoryTab}
        onTabChange={details.onMemoryTabChange}
        onBack={() => details.onViewChange("mission")}
        showMemory={showMemory}
        showInstructions={showInstructions}
      />
    );
  }

  const showQueue = visible.inbox;
  const showFleet = visible.supervisedThreads;
  const missionAnchorId =
    order.find(
      (id) => (id === "inbox" && showQueue) || (id === "supervisedThreads" && showFleet),
    ) ?? null;
  const missionNode =
    missionAnchorId !== null ? (
      <BotMissionPanel
        environmentId={environmentId}
        {...details.runtime}
        activeTab={details.missionTab}
        onTabChange={details.onMissionTabChange}
        onHandoffStarted={onHandoffStarted}
        showQueue={showQueue}
        showFleet={showFleet}
        bordered={false}
      />
    ) : null;

  const blocks: Record<BotDetailsItemId, ReactNode> = {
    inbox: missionAnchorId === "inbox" ? missionNode : null,
    supervisedThreads: missionAnchorId === "supervisedThreads" ? missionNode : null,
    memory: null,
    instructions: null,
    lineage:
      visible.lineage && threadId !== undefined ? (
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={threadId}
          showLineage
          showSideChats={false}
          isBotThread
          botActivityWindow={
            serverConfig?.settings.botActivityWindow ?? DEFAULT_BOT_ACTIVITY_WINDOW
          }
        />
      ) : null,
    tasks:
      visible.tasks && taskList ? (
        <ThreadDetailsTasks plan={taskList} compact={density !== "full"} />
      ) : null,
    machineLoad: visible.machineLoad ? (
      <ThreadDetailsMachineLoad environmentId={environmentId} />
    ) : null,
  };

  return (
    <div className="group/details-items flex min-w-0 flex-col">
      <BotSettingsPanel
        environmentId={environmentId}
        botName={details.runtime.botName}
        botIcon={details.runtime.botIcon}
        forceExpanded={details.view === "settings"}
        onExpandedChange={(expanded) => {
          if (!expanded && details.view === "settings") {
            details.onViewChange("mission");
          }
        }}
        showMemory={showMemory}
        showInstructions={showInstructions}
        onOpenMemory={() => details.onViewChange("memory")}
        onOpenWatchdog={
          showFleet
            ? () => {
                details.onViewChange("mission");
                details.onMissionTabChange("fleet");
              }
            : undefined
        }
      />
      <div className="border-t border-border/65 not-has-[[data-thread-details-block]:not(:empty)]:hidden">
        <ThreadDetailsBlocks
          order={order}
          blocks={blocks}
          density={density}
          definitions={BOT_DETAILS_BLOCKS}
          onMoveBlock={(activeId, overId) =>
            updateClientSettings({
              botDetailsOrder: moveBotDetailsBlock(order, activeId, overId, MISSION_GROUPED_IDS),
            })
          }
        />
      </div>
      {onOpenCustomizeMenu !== undefined ? (
        <div className="border-t border-border/65 p-2 group-has-[[data-thread-details-block]:not(:empty)]/details-items:hidden">
          <ThreadDetailsControl
            size="xs"
            variant="ghost"
            part="row"
            panel
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              onOpenCustomizeMenu({ x: rect.left, y: rect.bottom });
            }}
          >
            <SlidersHorizontalIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
            <span className={cn("ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS)}>{gt`Customize`}</span>
          </ThreadDetailsControl>
        </div>
      ) : null}
    </div>
  );
}

function BotDetailsContextMenu({
  position,
  onClose,
  onVisibilityChange,
}: {
  readonly position: { x: number; y: number } | null;
  readonly onClose: () => void;
  readonly onVisibilityChange?: ((next: ClientSettings["botDetailsItems"]) => void) | undefined;
}) {
  return (
    <Menu open={position !== null} onOpenChange={(open) => !open && onClose()}>
      <MenuPopup
        anchor={
          position
            ? {
                getBoundingClientRect: () => new DOMRect(position.x, position.y, 0, 0),
              }
            : undefined
        }
        align="start"
        side="bottom"
      >
        <BotDetailsItemsMenuItems onVisibilityChange={onVisibilityChange} />
      </MenuPopup>
    </Menu>
  );
}

interface BotMissionDetailsCardProps extends Pick<
  ComponentProps<typeof ThreadDetailsCard>,
  "anchor" | "handle"
> {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly taskList?: TaskListPlan | null | undefined;
  readonly details: BotMissionDetailsState;
  readonly onHandoffStarted?: (() => void) | undefined;
}

/** Unified `/bot` thread details card hosting Bot settings, Memory, Mission, and customizable sections. */
export function BotMissionDetailsCard({
  environmentId,
  threadId,
  taskList = null,
  anchor,
  handle,
  details,
  onHandoffStarted,
}: BotMissionDetailsCardProps) {
  const visible = useClientSettings(resolveBotDetailsVisibility);
  const order = useClientSettings(resolveBotDetailsOrder);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const enabledKey = BOT_DETAILS_ITEMS.filter((item) => visible[item.id])
    .map((item) => item.id)
    .join();
  const effectiveView =
    details.view === "memory" && !visible.memory && !visible.instructions
      ? "mission"
      : details.view;
  const handleVisibilityChange = (nextItems: ClientSettings["botDetailsItems"]) => {
    const nextVisible = resolveBotDetailsVisibility({ botDetailsItems: nextItems });
    if (details.view === "memory" && !nextVisible.memory && !nextVisible.instructions) {
      details.onViewChange("mission");
    }
  };

  return (
    <ThreadDetailsCard
      threadRef={{ environmentId, threadId }}
      anchor={anchor}
      handle={handle}
      contentKey={`bot-mission:${effectiveView}:${
        effectiveView === "memory" ? details.memoryTab : details.missionTab
      }:${order.join()}:${enabledKey}`}
      onContextMenu={(event) => {
        if (!shouldOpenCardContextMenu(event)) return;
        event.preventDefault();
        setMenuPosition({ x: event.clientX, y: event.clientY });
      }}
    >
      {(density) => (
        <>
          <BotMissionDetailsBody
            environmentId={environmentId}
            threadId={threadId}
            taskList={taskList}
            density={density}
            details={details}
            onHandoffStarted={onHandoffStarted}
            onOpenCustomizeMenu={setMenuPosition}
          />
          <BotDetailsContextMenu
            position={menuPosition}
            onClose={() => setMenuPosition(null)}
            onVisibilityChange={handleVisibilityChange}
          />
        </>
      )}
    </ThreadDetailsCard>
  );
}

/** Fallback details popover on `/bot` while the Bot chat is popped out or not yet mounted. */
export function BotMissionFallbackPopover({
  environmentId,
  threadId,
  taskList = null,
  anchor,
  handle,
  open,
  onOpenChange,
  details,
  onHandoffStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId?: ThreadId | undefined;
  readonly taskList?: TaskListPlan | null | undefined;
  readonly anchor: RefObject<Element | null>;
  readonly handle?: ReturnType<typeof PopoverCreateHandle> | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly details: BotMissionDetailsState;
  readonly onHandoffStarted?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const handleVisibilityChange = (nextItems: ClientSettings["botDetailsItems"]) => {
    const nextVisible = resolveBotDetailsVisibility({ botDetailsItems: nextItems });
    if (details.view === "memory" && !nextVisible.memory && !nextVisible.instructions) {
      details.onViewChange("mission");
    }
  };
  return (
    <Popover
      handle={handle}
      open={open}
      onOpenChange={(nextOpen, eventDetails) => {
        // Escape during a block drag cancels the drag, which listens on the document.
        if (
          !nextOpen &&
          eventDetails.reason === "escape-key" &&
          eventDetails.event.target instanceof Element &&
          eventDetails.event.target.closest(
            "[aria-roledescription='sortable'][aria-pressed='true']",
          )
        ) {
          eventDetails.cancel();
          eventDetails.allowPropagation();
          return;
        }
        const target =
          eventDetails.reason === "focus-out"
            ? (eventDetails.event as FocusEvent).relatedTarget
            : eventDetails.reason === "outside-press"
              ? eventDetails.event.target
              : null;
        if (
          !nextOpen &&
          target instanceof Element &&
          target.closest("[data-bot-details-trigger]")
        ) {
          eventDetails.cancel();
          return;
        }
        onOpenChange(nextOpen);
      }}
    >
      <PopoverPopup
        role="dialog"
        aria-label={gt`Thread details`}
        anchor={anchor}
        align="end"
        alignOffset={THREAD_DETAILS_CARD_GAP - 8}
        collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}
        side="bottom"
        variant="panel"
        padding="none"
      >
        <div data-thread-details-panel="popover">
          {/* Avoid contain-paint and backdrop-filter here so nested glass menus cannot wipe this card in Chromium. */}
          <div
            className="grid max-h-[min(calc(100dvh-6.5rem),calc(var(--available-height,100dvh)-1rem))] grid-rows-[minmax(0,1fr)] overflow-hidden rounded-2xl border border-border/80 bg-popover/96 text-popover-foreground shadow-lg shadow-black/20 dark:shadow-xl dark:shadow-black/55"
            data-thread-details-card
            onContextMenu={(event) => {
              if (!shouldOpenCardContextMenu(event)) return;
              event.preventDefault();
              setMenuPosition({ x: event.clientX, y: event.clientY });
            }}
          >
            <ScrollArea scrollFade className="min-h-0">
              <BotMissionDetailsBody
                environmentId={environmentId}
                threadId={threadId}
                taskList={taskList}
                details={details}
                onHandoffStarted={onHandoffStarted}
                onOpenCustomizeMenu={setMenuPosition}
              />
            </ScrollArea>
          </div>
          <BotDetailsContextMenu
            position={menuPosition}
            onClose={() => setMenuPosition(null)}
            onVisibilityChange={handleVisibilityChange}
          />
        </div>
      </PopoverPopup>
    </Popover>
  );
}
