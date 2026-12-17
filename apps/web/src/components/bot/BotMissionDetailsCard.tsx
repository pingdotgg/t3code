import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ComponentProps } from "react";

import { ThreadDetailsCard } from "../chat/ThreadDetailsCard";
import { BotMemoryInstructionsPanel, type BotMemoryTab } from "./BotMemoryInstructionsPanel";
import {
  BotMissionPanel,
  type BotMissionPanelRuntime,
  type BotMissionPanelTab,
} from "./BotMissionPanel";

export type BotMissionDetailsView = "mission" | "memory";

export interface BotMissionDetailsState {
  readonly runtime: BotMissionPanelRuntime;
  readonly view: BotMissionDetailsView;
  readonly missionTab: BotMissionPanelTab;
  readonly memoryTab: BotMemoryTab;
  readonly onViewChange: (view: BotMissionDetailsView) => void;
  readonly onMissionTabChange: (tab: BotMissionPanelTab) => void;
  readonly onMemoryTabChange: (tab: BotMemoryTab) => void;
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
        details.view === "mission" ? details.missionTab : details.memoryTab
      }`}
    >
      {() =>
        details.view === "memory" ? (
          <BotMemoryInstructionsPanel
            environmentId={environmentId}
            activeTab={details.memoryTab}
            onTabChange={details.onMemoryTabChange}
            onBack={() => details.onViewChange("mission")}
          />
        ) : (
          <BotMissionPanel
            environmentId={environmentId}
            {...details.runtime}
            activeTab={details.missionTab}
            onTabChange={details.onMissionTabChange}
            onHandoffStarted={onHandoffStarted}
          />
        )
      }
    </ThreadDetailsCard>
  );
}
