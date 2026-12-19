import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import type { ComponentProps, RefObject } from "react";

import { ThreadDetailsCard } from "../chat/ThreadDetailsCard";
import { THREAD_DETAILS_CARD_GAP } from "../chat/threadDetailsCardLayout";
import { Popover, PopoverCreateHandle, PopoverPopup } from "../ui/popover";
import { ScrollArea } from "../ui/scroll-area";
import { BotMemoryInstructionsPanel, type BotMemoryTab } from "./BotMemoryInstructionsPanel";
import {
  BotMissionPanel,
  type BotMissionPanelRuntime,
  type BotMissionPanelTab,
} from "./BotMissionPanel";
import { BotSettingsPanel } from "./BotSettingsPanel";

export type BotMissionDetailsView = "mission" | "memory" | "settings";

export interface BotMissionDetailsState {
  readonly runtime: BotMissionPanelRuntime;
  readonly view: BotMissionDetailsView;
  readonly missionTab: BotMissionPanelTab;
  readonly memoryTab: BotMemoryTab;
  readonly onViewChange: (view: BotMissionDetailsView) => void;
  readonly onMissionTabChange: (tab: BotMissionPanelTab) => void;
  readonly onMemoryTabChange: (tab: BotMemoryTab) => void;
}

function BotMissionDetailsBody({
  environmentId,
  details,
  onHandoffStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly details: BotMissionDetailsState;
  readonly onHandoffStarted?: (() => void) | undefined;
}) {
  if (details.view === "memory") {
    return (
      <BotMemoryInstructionsPanel
        environmentId={environmentId}
        activeTab={details.memoryTab}
        onTabChange={details.onMemoryTabChange}
        onBack={() => details.onViewChange("mission")}
      />
    );
  }
  return (
    <div className="flex min-w-0 flex-col">
      <BotSettingsPanel
        environmentId={environmentId}
        botName={details.runtime.botName}
        botIcon={details.runtime.botIcon}
        memoryTab={details.memoryTab}
        onMemoryTabChange={details.onMemoryTabChange}
        collapsible
        forceExpanded={details.view === "settings"}
        onExpandedChange={(expanded) => {
          if (!expanded && details.view === "settings") {
            details.onViewChange("mission");
          }
        }}
        onOpenMemory={() => details.onViewChange("memory")}
        onOpenWatchdog={() => {
          details.onViewChange("mission");
          details.onMissionTabChange("fleet");
        }}
      />
      <BotMissionPanel
        environmentId={environmentId}
        {...details.runtime}
        activeTab={details.missionTab}
        onTabChange={details.onMissionTabChange}
        onHandoffStarted={onHandoffStarted}
      />
    </div>
  );
}

interface BotMissionDetailsCardProps extends Pick<
  ComponentProps<typeof ThreadDetailsCard>,
  "anchor" | "handle"
> {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly details: BotMissionDetailsState;
  readonly onHandoffStarted?: (() => void) | undefined;
}

/** Unified `/bot` thread details card hosting Bot settings, Memory, and Mission tabs. */
export function BotMissionDetailsCard({
  environmentId,
  threadId,
  anchor,
  handle,
  details,
  onHandoffStarted,
}: BotMissionDetailsCardProps) {
  return (
    <ThreadDetailsCard
      threadRef={{ environmentId, threadId }}
      anchor={anchor}
      handle={handle}
      wide
      contentKey={`bot-mission:${details.view}:${
        details.view === "memory" ? details.memoryTab : details.missionTab
      }`}
    >
      {() => (
        <BotMissionDetailsBody
          environmentId={environmentId}
          details={details}
          onHandoffStarted={onHandoffStarted}
        />
      )}
    </ThreadDetailsCard>
  );
}

/** Fallback details popover on `/bot` while the Bot chat is popped out or not yet mounted. */
export function BotMissionFallbackPopover({
  environmentId,
  anchor,
  handle,
  open,
  onOpenChange,
  details,
  onHandoffStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly anchor: RefObject<Element | null>;
  readonly handle?: ReturnType<typeof PopoverCreateHandle> | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly details: BotMissionDetailsState;
  readonly onHandoffStarted?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <Popover
      handle={handle}
      open={open}
      onOpenChange={(nextOpen, eventDetails) => {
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
        panelWidth="wide"
        padding="none"
      >
        <div data-thread-details-panel="popover">
          <div
            className="dropdown-glass isolate contain-paint grid max-h-[min(calc(100dvh-6.5rem),calc(var(--available-height,100dvh)-1rem))] grid-rows-[minmax(0,1fr)] overflow-hidden rounded-2xl"
            data-thread-details-card
          >
            <ScrollArea scrollFade className="min-h-0">
              <BotMissionDetailsBody
                environmentId={environmentId}
                details={details}
                onHandoffStarted={onHandoffStarted}
              />
            </ScrollArea>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
