import type {
  DispatchPlanCardData,
  DispatchRunProgressCardData,
  PluginCardAction,
  PluginCheckState,
} from "@t3tools/contracts";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { msg } from "gt-react";

import { m, type MessageResolver } from "~/i18n/messages";
import { cardAction } from "./shared/cardFormat.logic";

type PlanPhase = DispatchPlanCardData["phases"][number];

export type CardTone = "success" | "destructive" | "warning" | "muted";
export type CheckIconName = "check" | "x" | "history" | "dashed" | "circle" | "minus";

const compareIds = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

export function phasesByWave(
  phases: ReadonlyArray<PlanPhase>,
): ReadonlyArray<{ wave: number; phases: ReadonlyArray<PlanPhase> }> {
  const byWave = new Map<number, PlanPhase[]>();
  for (const phase of phases) {
    const group = byWave.get(phase.wave);
    if (group) group.push(phase);
    else byWave.set(phase.wave, [phase]);
  }
  return [...byWave.entries()]
    .toSorted(([a], [b]) => a - b)
    .map(([wave, group]) => ({
      wave,
      phases: group.toSorted((a, b) => compareIds(a.id, b.id)),
    }));
}

export function planSummary(
  data: { readonly phases: ReadonlyArray<PlanPhase> },
  resolve: MessageResolver = m,
): string {
  if (data.phases.length === 0) return resolve(msg("No phases yet"));
  const waves = new Set(data.phases.map((phase) => phase.wave)).size;
  return resolve(
    msg(
      "{phases, plural, one {{phases} phase} other {{phases} phases}} in {waves, plural, one {{waves} wave} other {{waves} waves}}",
      { phases: data.phases.length, waves },
    ),
  );
}

export function tierLabel(tier: string): string {
  return tier.charAt(0).toUpperCase() + tier.slice(1);
}

export function isDraftPlan(data: { readonly status: string }): boolean {
  return data.status === "draft";
}

export function phaseStatus(
  status: string,
  resolve: MessageResolver = m,
): {
  icon: CheckIconName;
  tone: CardTone;
  label: string;
} {
  switch (status) {
    case "done":
    case "complete":
      return {
        icon: "check",
        tone: "success",
        label: resolve(msg("Done", { $context: "status of a check, phase or run" })),
      };
    case "failed":
      return {
        icon: "x",
        tone: "destructive",
        label: resolve(msg("Failed", { $context: "status of a check, phase or run" })),
      };
    case "running":
    case "executing":
      return checkTone("running", resolve);
    case "pending":
      return checkTone("pending", resolve);
    default:
      return { icon: "minus", tone: "muted", label: status };
  }
}

export function hasPlanFooter(card: {
  readonly actions: ReadonlyArray<PluginCardAction>;
}): boolean {
  return cardAction(card, "request-changes") !== null || cardAction(card, "approve") !== null;
}

export function checkTone(
  state: PluginCheckState,
  resolve: MessageResolver = m,
): {
  icon: CheckIconName;
  tone: CardTone;
  label: string;
} {
  switch (state) {
    case "pass":
      return {
        icon: "check",
        tone: "success",
        label: resolve(msg("Pass", { $context: "status of a check, phase or run" })),
      };
    case "fail":
      return {
        icon: "x",
        tone: "destructive",
        label: resolve(msg("Fail", { $context: "status of a check, phase or run" })),
      };
    case "stale":
      return {
        icon: "history",
        tone: "warning",
        label: resolve(msg("Stale", { $context: "status of a check, phase or run" })),
      };
    case "running":
      return {
        icon: "dashed",
        tone: "muted",
        label: resolve(msg("Running", { $context: "status of a check, phase or run" })),
      };
    case "pending":
      return {
        icon: "circle",
        tone: "muted",
        label: resolve(msg("Pending", { $context: "status of a check, phase or run" })),
      };
    case "skipped":
      return {
        icon: "minus",
        tone: "muted",
        label: resolve(msg("Skipped", { $context: "status of a check, phase or run" })),
      };
  }
}

export function runSummary(
  data: Pick<DispatchRunProgressCardData, "phases" | "phasesTotal" | "costUsd">,
  resolve: MessageResolver = m,
): string {
  const done = data.phases.filter((phase) => phase.state === "done").length;
  const progress = resolve(
    msg("{done} of {total, plural, one {{total} phase} other {{total} phases}}", {
      done,
      total: data.phasesTotal,
    }),
  );
  return data.costUsd === null ? progress : `${progress} · ${formatUsd(data.costUsd)}`;
}

type RunOutcome = DispatchRunProgressCardData["outcome"];

// A card with an outcome this build does not know reads as Aborted: showing Running would
// hide a run that has already ended.
export function outcomeLabel(outcome: RunOutcome, resolve: MessageResolver = m): string {
  switch (outcome) {
    case "running":
      return resolve(msg("Running", { $context: "status of a check, phase or run" }));
    case "passed":
      return resolve(msg("Passed", { $context: "status of a check, phase or run" }));
    case "failed":
      return resolve(msg("Failed", { $context: "status of a check, phase or run" }));
    default:
      return resolve(msg("Aborted", { $context: "status of a check, phase or run" }));
  }
}

export function outcomeTone(outcome: RunOutcome): CardTone {
  switch (outcome) {
    case "running":
      return "muted";
    case "passed":
      return "success";
    case "failed":
      return "destructive";
    default:
      return "warning";
  }
}

export function settledReason(
  data: Pick<DispatchRunProgressCardData, "outcome" | "reason">,
): string | null {
  if (data.outcome === "running") return null;
  const reason = data.reason?.trim() ?? "";
  return reason === "" ? null : reason;
}

export function attemptLabel(attempt: number | null, resolve: MessageResolver = m): string | null {
  return attempt !== null && attempt > 1 ? resolve(msg("attempt {attempt}", { attempt })) : null;
}

export function runStepTrailing(
  phase: Pick<DispatchRunProgressCardData["phases"][number], "state" | "attempt">,
  resolve: MessageResolver = m,
): string | null {
  const parts = [
    phase.state === "stale" ? resolve(msg("no heartbeat")) : null,
    attemptLabel(phase.attempt, resolve),
  ];
  const label = parts.filter((part) => part !== null).join(" · ");
  return label === "" ? null : label;
}

export function toneClassName(tone: CardTone): string {
  switch (tone) {
    case "destructive":
      return "text-destructive-foreground";
    case "warning":
      return "text-warning-foreground";
    case "success":
      return "text-success-foreground";
    case "muted":
      return "text-secondary-label";
  }
}
