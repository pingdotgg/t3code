import { AuthOrchestrationOperateScope, threadLowEnergyActive } from "@t3tools/contracts";
import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT } from "gt-react";
import { BatteryLowIcon } from "lucide-react";

import { useEnvironmentLowEnergyMode, useThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

/** Shown while agents answer this thread in low-energy style; a click turns it off here. */
export function LowEnergyIndicator({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const thread = useThreadShell(threadRef);
  const lowEnergyMode = useEnvironmentLowEnergyMode(threadRef.environmentId);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const setLowEnergy = useOrchestrationCommand(threadEnvironment.setLowEnergy, {
    reportFailure: false,
  });
  if (
    thread === null ||
    lowEnergyMode === null ||
    !threadLowEnergyActive(thread.source, lowEnergyMode)
  ) {
    return null;
  }
  // Off for this thread: back to the setting when that is off, otherwise an explicit off.
  const turnOff = async () => {
    const followed = threadLowEnergyActive(
      { ...thread.source, lowEnergy: undefined },
      lowEnergyMode,
    );
    const result = await setLowEnergy({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, lowEnergy: followed ? false : null },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Failed to update low-energy replies`,
        description: error instanceof Error ? error.message : gt`An error occurred.`,
      });
    }
  };
  const label = (
    <>
      <BatteryLowIcon aria-hidden />
      <T>Low energy</T>
    </>
  );
  return canOperate ? (
    <SharedTooltipTrigger
      render={
        <Badge
          variant="info"
          size="sm"
          render={
            <button
              type="button"
              aria-label={gt`Turn off low-energy replies for this thread`}
              onClick={() => void turnOff()}
            />
          }
        />
      }
      label={gt`Agents reply briefly and visually here. Click to turn off for this thread.`}
    >
      {label}
    </SharedTooltipTrigger>
  ) : (
    <SharedTooltipTrigger
      render={<Badge variant="info" size="sm" />}
      label={gt`Agents reply briefly and visually here.`}
    >
      {label}
    </SharedTooltipTrigger>
  );
}
