import { useAtomValue } from "@effect/atom-react";
import {
  GOAL_WATCHDOG_MAX_CONSECUTIVE_STALLS,
  type EnvironmentId,
  type GoalWatchdogThreadState,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { AlertTriangleIcon, TargetIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export function useGoalWatchdogThread(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
}): {
  readonly state: GoalWatchdogThreadState | null;
  readonly canToggle: boolean;
  readonly toggle: () => Promise<void>;
  readonly bannerItem: ComposerBannerStackItem | null;
} {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const { environmentId, threadId } = input;

  const liveQuery = useEnvironmentQuery(
    environmentId !== null && threadId !== null
      ? serverEnvironment.goalWatchdogLive({ environmentId, input: {} })
      : null,
  );
  const permission = useAtomValue(serverEnvironment.setGoalWatchdog.permissionAtom(environmentId));
  const setGoalWatchdog = useAtomCommand(serverEnvironment.setGoalWatchdog, {
    label: "goal watchdog toggle",
  });

  const state =
    threadId === null
      ? null
      : (liveQuery.data?.threads.find((entry) => entry.threadId === threadId) ?? null);
  const isActive = state !== null && state.enabled && state.status === "active";
  const canToggle = environmentId !== null && threadId !== null && permission;

  const setEnabled = async (enabled: boolean) => {
    if (environmentId === null || threadId === null || busy) return;
    setBusy(true);
    await setGoalWatchdog({
      environmentId,
      input: { threadId, enabled },
    }).then(
      () => {
        setBusy(false);
      },
      () => {
        setBusy(false);
      },
    );
  };

  const toggle = () => setEnabled(!isActive);

  let bannerItem: ComposerBannerStackItem | null = null;
  if (state !== null && state.enabled && state.status === "active") {
    const progressParts: Array<string> = [];
    if (state.continuationCount > 0) {
      progressParts.push(`${state.continuationCount} wakes`);
    }
    if (state.consecutiveStalls > 0) {
      progressParts.push(
        `stall ${state.consecutiveStalls}/${GOAL_WATCHDOG_MAX_CONSECUTIVE_STALLS}`,
      );
    }
    bannerItem = {
      id: `goal-watchdog:active:${state.threadId}`,
      variant: "info",
      group: "attention",
      icon: <TargetIcon className="size-3.5" />,
      title:
        progressParts.length > 0
          ? gt`Goal watchdog active (${progressParts.join(", ")})`
          : gt`Goal watchdog active`,
      actions: (
        <Button
          size="xs"
          variant="outline"
          disabled={busy || !permission}
          onClick={() => {
            void setEnabled(false);
          }}
        >
          {gt`Cancel goal`}
        </Button>
      ),
    };
  } else if (state !== null && state.status === "stalled") {
    bannerItem = {
      id: `goal-watchdog:stalled:${state.threadId}`,
      variant: "warning",
      group: "attention",
      icon: <AlertTriangleIcon className="size-3.5" />,
      title: gt`Goal watchdog paused after ${state.consecutiveStalls} consecutive stalls`,
      description: state.lastStallReason ?? undefined,
      actions: (
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="outline"
            disabled={busy || !permission}
            onClick={() => {
              void setEnabled(true);
            }}
          >
            {gt`Resume`}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={busy || !permission}
            onClick={() => {
              void setEnabled(false);
            }}
          >
            {gt`Cancel goal`}
          </Button>
        </div>
      ),
    };
  }

  return {
    state,
    canToggle,
    toggle,
    bannerItem,
  };
}
