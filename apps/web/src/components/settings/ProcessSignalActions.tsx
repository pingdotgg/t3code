import type { ServerProcessSignal } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const SIGNAL_SHORT_NAMES = { SIGINT: "INT", SIGKILL: "KILL" } as const;

export function ProcessSignalActions({
  disabled,
  onSignal,
}: {
  disabled: boolean;
  onSignal: (signal: ServerProcessSignal) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex items-center justify-end gap-1">
      <SharedTooltipTrigger
        render={
          <Button
            size="micro"
            variant="secondary"
            disabled={disabled}
            aria-label={gt`Send ${{ signal: "SIGINT" }}`}
            onClick={() => onSignal("SIGINT")}
          >
            {SIGNAL_SHORT_NAMES.SIGINT}
          </Button>
        }
        label={
          <>
            <T>
              Send <Var>{"SIGINT"}</Var>
            </T>
          </>
        }
      />
      <SharedTooltipTrigger
        render={
          <Button
            size="micro"
            variant="destructive-tint"
            disabled={disabled}
            aria-label={gt`Send ${{ signal: "SIGKILL" }}`}
            onClick={() => onSignal("SIGKILL")}
          >
            {SIGNAL_SHORT_NAMES.SIGKILL}
          </Button>
        }
        label={
          <>
            <T>
              Send <Var>{"SIGKILL"}</Var>
            </T>
          </>
        }
      />
    </div>
  );
}
