import { formatModelSelectionEffort } from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import {
  pipelineStepStatusLabel,
  pipelineStepWaitLabel,
} from "@t3tools/client-runtime/pipeline-run-presentation";
import type { PipelineStepWait } from "@t3tools/client-runtime/state/pipeline-nesting";
import type { ModelSelection, PipelineRun, PipelineRunStep } from "@t3tools/contracts";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import { msg, type Msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { getTriggerDisplayModelName } from "./providerIconUtils";

export interface PipelineStepModelLabel {
  readonly entry: ProviderInstanceEntry | null;
  readonly model: string;
  readonly effort: string | null;
}

/** Same model and effort wording as the provider-subagent bar. */
export function pipelineStepModelLabel(
  selection: ModelSelection,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): PipelineStepModelLabel {
  const entry = entries.find((candidate) => candidate.instanceId === selection.instanceId) ?? null;
  if (entry === null) {
    return { entry: null, model: formatModelSlugName(selection.model), effort: null };
  }
  const slug = resolveSelectableModel(entry.driverKind, selection.model, entry.models);
  const catalogModel = entry.models.find((model) => model.slug === slug);
  return {
    entry,
    model: catalogModel
      ? getTriggerDisplayModelName(catalogModel, entry.driverKind)
      : formatModelSlugName(selection.model),
    effort: formatModelSelectionEffort(selection, entry.models),
  };
}

export type PipelineChildLiveState = "approval" | "input" | "working";

const PIPELINE_CHILD_LIVE_STATE_LABEL: Record<PipelineChildLiveState, string | Msg> = {
  approval: msg("Needs approval"),
  input: msg("Needs input"),
  working: msg({ context: "pipeline step status" })`Working`,
};

/** What the step's thread is doing right now, or null when it is idle or not loaded. */
export function pipelineChildLiveState(
  shell: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "runtime"
  > | null,
): PipelineChildLiveState | null {
  if (shell === null) return null;
  if (shell.hasPendingApprovals) return "approval";
  if (shell.hasPendingUserInput) return "input";
  return threadRuntimeIsActive(shell.runtime) ? "working" : null;
}

export interface PipelineStepStatusDisplay {
  readonly label: string;
  readonly tone: "default" | "working" | "attention";
}

/**
 * The one status a step row shows. A running step reports what its thread is doing, with the
 * sidebar's wording; every other step, and a running step whose thread is idle or not loaded,
 * reports the step's own status.
 */
export function pipelineStepStatusDisplay(
  step: Pick<PipelineRunStep, "status">,
  liveState: PipelineChildLiveState | null,
  /** The run paused because this step ended its turn without handing off. */
  awaitingHandoff = false,
  /** What the step's thread waits on, so it reads as waiting rather than needing the user. */
  wait: PipelineStepWait | null = null,
  /** The run is paused at this step: a failed or stopped one waits on the user. */
  pausedAtStep = false,
  resolve: MessageResolver = m,
): PipelineStepStatusDisplay {
  if (step.status === "running" && awaitingHandoff && wait === "possibly_stuck") {
    return { label: pipelineStepWaitLabel(wait, resolve), tone: "attention" };
  }
  if (step.status === "running" && liveState !== null) {
    return {
      label: resolve(PIPELINE_CHILD_LIVE_STATE_LABEL[liveState]),
      tone: liveState === "working" ? "working" : "attention",
    };
  }
  if (step.status === "running" && awaitingHandoff && wait !== null) {
    return { label: pipelineStepWaitLabel(wait, resolve), tone: "default" };
  }
  if (step.status === "running" && awaitingHandoff) {
    return {
      label: resolve(msg({ context: "pipeline step status" })`No handoff`),
      tone: "attention",
    };
  }
  return {
    label: pipelineStepStatusLabel(step, resolve),
    tone:
      pausedAtStep &&
      (step.status === "failed" || step.status === "stopped" || step.status === "cancelled")
        ? "attention"
        : "default",
  };
}

/** The run with the later `updatedAt`; a command's result can arrive before the subscription's. */
export function newerPipelineRun(live: PipelineRun, fromCommand: PipelineRun | null): PipelineRun {
  return fromCommand !== null &&
    fromCommand.id === live.id &&
    Date.parse(fromCommand.updatedAt) > Date.parse(live.updatedAt)
    ? fromCommand
    : live;
}
