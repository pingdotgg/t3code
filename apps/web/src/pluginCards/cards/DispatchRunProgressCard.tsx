import { useGT, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { PluginCardShell } from "../core/PluginCardShell";
import { PluginCardStep } from "../core/PluginCardStep";
import type { PluginCardRendererProps } from "../core/types";
import {
  outcomeLabel,
  outcomeTone,
  runStepTrailing,
  runSummary,
  settledReason,
  toneClassName,
} from "./dispatchCards.logic";

export function DispatchRunProgressCard({ card }: PluginCardRendererProps<"dispatch.runProgress">) {
  const gt = useGT();
  const messages = useMessages();
  const data = card.data;
  const reason = settledReason(data);
  return (
    <PluginCardShell
      label={gt("Run", { $context: "noun, one agent run of a plan part" })}
      title={
        <span className="inline-flex min-w-0 items-center gap-x-3">
          <span className="shrink-0">
            {gt("Run", { $context: "noun, one agent run of a plan part" })}
          </span>
          <span className="min-w-0 truncate font-normal text-muted-foreground">
            {data.part} · {gt("wave {wave}", { wave: data.wave })}
          </span>
          <span className="shrink-0 font-normal text-muted-foreground">
            {runSummary(data, messages)}
          </span>
        </span>
      }
      actions={
        <span className={cn("text-xs font-medium", toneClassName(outcomeTone(data.outcome)))}>
          {outcomeLabel(data.outcome, messages)}
        </span>
      }
    >
      <div className="px-2 pb-2">
        {data.phases.map((phase) => (
          <PluginCardStep
            key={phase.id}
            state={phase.state}
            label={phase.name}
            trailing={runStepTrailing(phase, messages)}
          />
        ))}
      </div>
      {reason === null ? null : (
        <p className="px-3 pb-2.5 text-xs text-muted-foreground">{reason}</p>
      )}
    </PluginCardShell>
  );
}
