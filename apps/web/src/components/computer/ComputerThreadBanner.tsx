import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { MonitorIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import { computerEnvironment, useComputerThreadSummary } from "~/state/computer";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

/** Shown above the composer only when an agent explicitly hands off computer control to you. */
export function ComputerThreadBanner({
  environmentId,
  threadId,
  onOpenComputerPanel,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenComputerPanel?: () => void;
}) {
  const gt = useGT();
  const summary = useComputerThreadSummary(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const controlComputer = useAtomCommand(computerEnvironment.control, { reportFailure: false });
  const [busyControl, setBusyControl] = useState(false);

  if (!summary.enabled || summary.control === null) return null;

  const control = summary.control;
  const agentHandoffHere =
    control.pausedByHandoff &&
    control.pausedBy === "agent" &&
    (control.activeThreadId === undefined || control.activeThreadId === threadId);

  if (!agentHandoffHere) return null;

  const handleRelease = async () => {
    if (busyControl) return;
    setBusyControl(true);
    const result = await controlComputer({ environmentId, input: { action: "release" } });
    setBusyControl(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not update computer control`,
        description: String(squashAtomCommandFailure(result)),
      });
    }
  };

  return (
    <div className="space-y-2 rounded-xl border border-border/80 bg-card/80 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Badge size="sm" variant="warning">
            {gt`Your turn`}
          </Badge>
          <span className="truncate text-xs text-muted-foreground">
            {control.handoffReason ?? gt`Paused for handoff`}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {onOpenComputerPanel ? (
            <Button size="xs" variant="ghost" onClick={onOpenComputerPanel}>
              <MonitorIcon className="size-3.5" />
              <span>{gt`Open`}</span>
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="outline"
            disabled={!canOperate || busyControl}
            onClick={() => void handleRelease()}
          >
            <PlayIcon className="size-3.5" />
            <span>{gt`Hand back`}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}
