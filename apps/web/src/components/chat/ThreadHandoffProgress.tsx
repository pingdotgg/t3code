import { HANDOFF_PHASES, handoffProgress } from "@t3tools/client-runtime/handoff-request";
import type { OrchestrationV2ThreadHandoff } from "@t3tools/contracts";
import { useMessages } from "gt-react";

type Departing = Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>;

export function ThreadHandoffProgress({ handoff }: { readonly handoff: Departing }) {
  const m = useMessages();
  const step = HANDOFF_PHASES.findIndex((phase) => phase === handoff.phase);
  return (
    <span role="status" className="flex items-center gap-2 text-muted-foreground">
      {step >= 0 ? (
        <span aria-hidden className="flex shrink-0 gap-1">
          {HANDOFF_PHASES.map((phase, index) => (
            <span
              key={phase}
              className={
                index <= step
                  ? "h-1 w-5 rounded-sm bg-primary"
                  : "h-1 w-5 rounded-sm bg-foreground/15"
              }
            />
          ))}
        </span>
      ) : null}
      {handoffProgress(handoff, m)}
    </span>
  );
}
