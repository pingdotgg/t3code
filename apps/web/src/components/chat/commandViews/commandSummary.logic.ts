import type {
  OrchestrationV2CommandSummary,
  OrchestrationV2CommandSummaryChip,
  OrchestrationV2CommandViewKind,
} from "@t3tools/contracts";

import type { WorkLogToolLifecycleStatus } from "../../../session-logic";

export type CommandRowVariant = "running" | "ran" | "failed";

export type CommandMarkIconName =
  | "history"
  | "git-pull-request"
  | "git-branch"
  | "layers"
  | "route"
  | "plug";

export type CommandMark =
  | { readonly kind: "icon"; readonly icon: CommandMarkIconName }
  | { readonly kind: "initial"; readonly initial: string };

export type CommandTitleTense = "present" | "past" | "failed";

export type CommandTrailingFact =
  | { readonly kind: "elapsed" }
  | { readonly kind: "duration" }
  | { readonly kind: "failure"; readonly exitCode: number | null };

export interface CommandSummaryRowModel {
  readonly variant: CommandRowVariant;
  readonly mark: CommandMark;
  readonly title: {
    readonly view: OrchestrationV2CommandViewKind;
    readonly tense: CommandTitleTense;
    readonly subject: string | undefined;
    readonly service: string | undefined;
  };
  readonly chips: ReadonlyArray<OrchestrationV2CommandSummaryChip>;
  readonly trailing: CommandTrailingFact;
}

const MAX_RESULT_CHIPS = 3;

export function commandMark(view: OrchestrationV2CommandViewKind, service?: string): CommandMark {
  switch (view) {
    case "recall.turns":
    case "recall.find":
      return { kind: "icon", icon: "history" };
    case "glab.mr.view":
      return { kind: "icon", icon: "git-pull-request" };
    case "glab.ci.get":
    case "glab.ci.status":
      return { kind: "icon", icon: "git-branch" };
    case "dp.initiative.show":
      return { kind: "icon", icon: "layers" };
    case "dp.pair.digest":
      return { kind: "icon", icon: "route" };
    case "mcp-gateway.call": {
      const initial = service?.trim().charAt(0).toUpperCase();
      return initial ? { kind: "initial", initial } : { kind: "icon", icon: "plug" };
    }
  }
}

function rowVariant(
  lifecycleStatus: WorkLogToolLifecycleStatus | undefined,
  failed: boolean,
  exitCode: number | undefined,
): CommandRowVariant | null {
  switch (lifecycleStatus) {
    case "inProgress":
      return "running";
    case "failed":
      return "failed";
    case "completed":
      return failed || (exitCode !== undefined && exitCode !== 0) ? "failed" : "ran";
    // A stopped or declined command has no outcome the summary could describe.
    case "idle":
    case "stopped":
    case "declined":
    case undefined:
      return null;
  }
}

/** Returns null when the summary should not replace the row as it renders without one. */
export function commandSummaryRowModel(
  summary: OrchestrationV2CommandSummary,
  lifecycleStatus: WorkLogToolLifecycleStatus | undefined,
  failed: boolean,
  exitCode: number | undefined,
): CommandSummaryRowModel | null {
  const variant = rowVariant(lifecycleStatus, failed, exitCode);
  if (variant === null) return null;
  const chips =
    variant === "running"
      ? []
      : variant === "failed"
        ? summary.chips.filter((chip) => chip.fact === "error").slice(0, 1)
        : summary.chips.slice(0, MAX_RESULT_CHIPS);
  return {
    variant,
    mark: commandMark(summary.view, summary.service),
    title: {
      view: summary.view,
      tense: variant === "running" ? "present" : variant === "ran" ? "past" : "failed",
      subject: summary.subject,
      service: summary.service,
    },
    chips,
    trailing:
      variant === "running"
        ? { kind: "elapsed" }
        : variant === "ran"
          ? { kind: "duration" }
          : { kind: "failure", exitCode: exitCode ?? null },
  };
}

/** Seconds between two epoch-millisecond timestamps, or null when either is missing or out of order. */
export function commandDurationSeconds(
  startedAtMs: number | null | undefined,
  completedAtMs: number | null | undefined,
): number | null {
  if (startedAtMs == null || completedAtMs == null) return null;
  const ms = completedAtMs - startedAtMs;
  return ms >= 0 ? ms / 1000 : null;
}

export function formatCommandSeconds(totalSeconds: number): string {
  if (totalSeconds < 10) return `${Math.round(totalSeconds * 10) / 10}s`;
  const seconds = Math.floor(totalSeconds);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}
