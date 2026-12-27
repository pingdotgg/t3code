import type { ServerProvider } from "@t3tools/contracts/server";
import { differingExecutedModel, formatModelSlugName } from "@t3tools/shared/model";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { V2ItemSupport } from "./itemSupport.ts";
import { resolveSubagentMetadata } from "./subagentDisplay.ts";
import { formatSelectedEffort, REASONING_EFFORT_OPTION_IDS } from "./threadExecution.ts";

export interface ReplyModel {
  /** `Haiku 4.5 · High`, `Auto → Haiku 4.5` when routed, or the request when nothing was reported. */
  readonly label: string;
  /** What ran, what was asked for and what ran before, one sentence each. */
  readonly details: ReadonlyArray<string>;
  /** The provider ran another model than requested, and not the one it ran last time. */
  readonly rerouted: boolean;
}

/** Earlier attempts must never borrow the replacement attempt's request. */
export function requestedReplySelection({ run, providerTurn, attempts }: V2ItemSupport) {
  const id = providerTurn?.runAttemptId;
  if (id == null || id === run?.activeAttemptId) return run?.modelSelection;
  return attempts.find((attempt) => attempt.id === id)?.supersededModelSelection;
}

/** The model that wrote a settled reply. Null when no model ran or the turn is not loaded. */
export function resolveReplyModel(
  support: V2ItemSupport,
  provider: Pick<ServerProvider, "driver" | "models"> | null | undefined,
  resolve: M = mSource,
): ReplyModel | null {
  const { run, providerTurn: turn, previousReportedTurn: previous } = support;
  if (
    run === null ||
    turn === null ||
    turn.status === "pending" ||
    turn.status === "running" ||
    turn.contextDeferred === true ||
    turn.turnTokenUsage?.localCommand === true
  ) {
    return null;
  }

  const describe = (model: string) => {
    const { modelLabel, modelSlug } = resolveSubagentMetadata({ model, provider }, resolve);
    const known = provider?.models.find((candidate) => candidate.slug === modelSlug);
    return {
      name: known ? modelLabel : formatModelSlugName(model.slice(model.lastIndexOf("/") + 1)),
      descriptors: known?.capabilities?.optionDescriptors ?? [],
    };
  };
  const effortLabel = (
    descriptors: ReturnType<typeof describe>["descriptors"],
    effort: string | undefined,
  ) =>
    descriptors
      .flatMap((descriptor) =>
        descriptor.type === "select" && REASONING_EFFORT_OPTION_IDS.includes(descriptor.id)
          ? descriptor.options
          : [],
      )
      .find((option) => option.id === effort)?.label ?? effort;

  const selection = requestedReplySelection(support);
  // Old transcripts can have a report for a superseded attempt but no record of its request.
  const requestedModel = selection?.model ?? turn.model;
  if (requestedModel === undefined) return null;
  const requested = describe(requestedModel);
  const requestedEffort = selection && formatSelectedEffort(selection, requested.descriptors);
  const requestDetails =
    selection === undefined
      ? []
      : [
          requestedEffort
            ? resolve(
                msg`Requested ${{ model: requestedModel }} (reasoning: ${{ effort: requestedEffort }})`,
              )
            : resolve(msg`Requested ${{ model: requestedModel }}`),
        ];

  if (turn.model === undefined) {
    return {
      label: resolve(msg`Requested ${{ model: requested.name }}`),
      details: [resolve(msg("The provider did not report which model ran")), ...requestDetails],
      rerouted: false,
    };
  }

  const routedModel = differingExecutedModel(requestedModel, turn.model);
  const ran = routedModel === undefined ? requested : describe(routedModel);
  // An unrouted report that differs is the requested ID with its thinking level appended.
  const suffix = routedModel === undefined ? turn.model.slice(requestedModel.length + 1) : "";
  const reportedEffort = turn.effort ?? (suffix || undefined);
  const effort = effortLabel(ran.descriptors, reportedEffort);
  // A missing effort says nothing about whether it changed.
  const changed =
    previous === null ||
    previous.model !== turn.model ||
    (previous.effort !== undefined && turn.effort !== undefined && previous.effort !== turn.effort);
  const previousEffort =
    previous?.model && effortLabel(describe(previous.model).descriptors, previous.effort);

  return {
    label:
      (routedModel === undefined ? ran.name : `${requested.name} → ${ran.name}`) +
      (effort && reportedEffort !== "off" ? ` · ${effort}` : ""),
    details: [
      effort
        ? resolve(msg`Ran on ${{ model: turn.model }} (reasoning: ${{ effort }})`)
        : resolve(msg`Ran on ${{ model: turn.model }} (reasoning not reported)`),
      ...requestDetails,
      ...(changed && previous?.model
        ? [
            previousEffort
              ? resolve(
                  msg`Previously ran on ${{ model: previous.model }} (reasoning: ${{ effort: previousEffort }})`,
                )
              : resolve(msg`Previously ran on ${{ model: previous.model }}`),
          ]
        : []),
    ],
    rerouted: routedModel !== undefined && changed,
  };
}
