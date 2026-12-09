import {
  isCompactionCommandMessage,
  type ModelSelection,
  type OrchestrationV2ModelSwitch,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
  type RunId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  formatModelSlugName,
  getModelSelectionStringOptionValue,
  getProviderOptionCurrentValue,
} from "@t3tools/shared/model";

import { msg, type M } from "gt-i18n";

import { isReasoningSelect } from "./modelTraits.ts";
import { resolveModelShortName } from "./providerClients.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";
import type { ThreadStructure, ThreadStructureTurnItem } from "./state/models.ts";
import { REASONING_EFFORT_OPTION_IDS } from "./state/threadExecution.ts";

export type HandoffTimelineRun = Pick<
  OrchestrationV2Run,
  "id" | "ordinal" | "providerInstanceId" | "modelSelection" | "status"
>;

export type HandoffEndpoints = ReturnType<typeof resolveHandoffEndpoints>;

export function resolvePendingHandoff(
  projection: Pick<ThreadStructure, "runs" | "visibleTurnItems"> | null | undefined,
  selection: ModelSelection | null | undefined,
  providers: ReadonlyArray<ServerProvider>,
  // `/clear` armed a fresh session for the next message.
  freshSession = false,
): HandoffEndpoints | null {
  // A thread with an empty timeline has nothing to hand off. Any loaded row
  // counts: paging can leave a window of only tool rows.
  if (freshSession || !projection?.visibleTurnItems.length) return null;
  // A fresh session starts without the earlier conversation, so nothing is handed off to it,
  // from `/clear` until its run starts. A fresh run cancelled before starting no longer counts,
  // and a scheduled task's fresh run is a side conversation that leaves the thread's in place.
  const latest = projection.runs.findLast((run) => run.status !== "rolled_back");
  if (
    latest?.freshContext === true &&
    latest.startedAt === null &&
    (latest.status === "preparing" || latest.status === "queued" || latest.status === "starting") &&
    !projection.visibleTurnItems.some(
      ({ item }) =>
        item.type === "user_message" &&
        item.runId === latest.id &&
        item.scheduledTaskId !== undefined,
    )
  ) {
    return null;
  }
  // The handoff row is committed before the provider starts. Use its destination
  // during startup so the footer does not duplicate the committed handoff.
  const from = projection.runs.findLast(
    (run) =>
      run.status !== "rolled_back" &&
      (run.startedAt !== null || (run.status === "starting" && run.contextHandoffId !== null)),
  )?.modelSelection;
  if (from === undefined || selection == null) return null;
  const source = providers.find((provider) => provider.instanceId === from.instanceId);
  const target = providers.find((provider) => provider.instanceId === selection.instanceId);
  const needsHandoff =
    from.instanceId !== selection.instanceId &&
    (source?.continuation?.groupKey === undefined ||
      source.driver !== target?.driver ||
      source.continuation.groupKey !== target.continuation?.groupKey);
  return needsHandoff ? { from: [from], to: selection } : null;
}

export function resolveHandoffEndpoints(
  item: Pick<
    Extract<OrchestrationV2TurnItem, { type: "handoff" }>,
    "runId" | "fromModelSelections" | "fromProviderInstanceIds" | "toModel" | "toProviderInstanceId"
  >,
  runs: ReadonlyArray<HandoffTimelineRun>,
) {
  const handoffRun = item.runId === null ? undefined : runs.find((run) => run.id === item.runId);
  const toModel =
    item.toModel ??
    (handoffRun !== undefined && handoffRun.providerInstanceId === item.toProviderInstanceId
      ? handoffRun.modelSelection.model
      : undefined);
  const fromEndpoints: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly model?: string | undefined;
  }> =
    item.fromModelSelections !== undefined && item.fromModelSelections.length > 0
      ? item.fromModelSelections
      : item.fromProviderInstanceIds.map((instanceId) => ({
          instanceId,
          model: latestRunModelBefore(runs, instanceId, handoffRun?.ordinal),
        }));
  return { from: fromEndpoints, to: { instanceId: item.toProviderInstanceId, model: toModel } };
}

function latestRunModelBefore(
  runs: ReadonlyArray<HandoffTimelineRun>,
  instanceId: ProviderInstanceId,
  beforeOrdinal: number | undefined,
): string | undefined {
  let latest: HandoffTimelineRun | undefined;
  for (const run of runs) {
    if (run.providerInstanceId !== instanceId) continue;
    if (beforeOrdinal !== undefined && run.ordinal >= beforeOrdinal) continue;
    if (latest === undefined || run.ordinal > latest.ordinal) latest = run;
  }
  return latest?.modelSelection.model;
}

export type HandoffSwitchItem = Pick<
  Extract<OrchestrationV2TurnItem, { type: "handoff" }>,
  | "type"
  | "runId"
  | "status"
  | "fromModelSelections"
  | "fromProviderInstanceIds"
  | "toModel"
  | "toProviderInstanceId"
>;

type SwitchNoteSource =
  | OrchestrationV2ModelSwitch
  | {
      readonly handoff: HandoffSwitchItem;
      readonly runs: ReadonlyArray<HandoffTimelineRun>;
      readonly shownRunIds: ReadonlySet<RunId>;
    };

export function visibleSwitchRunId(item: ThreadStructureTurnItem): RunId | null {
  if (item.type === "handoff") return item.runId;
  if (
    item.type !== "user_message" ||
    (item.inputIntent === "queued_turn" && item.status === "pending") ||
    item.retryOfRunId !== undefined ||
    item.messageId.startsWith("async-answer:") ||
    isCompactionCommandMessage({ role: "user", ...item })
  )
    return null;
  return item.runId;
}

export function resolveThreadSwitchNote(
  source: OrchestrationV2ModelSwitch | HandoffSwitchItem,
  projection: Pick<ThreadStructure, "runs" | "visibleTurnItems"> | null | undefined,
  providers: ReadonlyArray<ServerProvider>,
) {
  if (!("type" in source)) return resolveSwitchNote(source, providers);
  const shownRunIds = new Set<RunId>();
  for (const { item } of projection?.visibleTurnItems ?? []) {
    const runId = visibleSwitchRunId(item);
    if (runId !== null) shownRunIds.add(runId);
  }
  return resolveSwitchNote(
    { handoff: source, runs: projection?.runs ?? [], shownRunIds },
    providers,
  );
}

type SwitchSelection = Omit<ModelSelection, "model"> & { readonly model?: string | undefined };

function resolveSwitchSelections(source: SwitchNoteSource) {
  if (!("handoff" in source)) return source;
  const { handoff, runs, shownRunIds } = source;
  const target = runs.find((run) => run.id === handoff.runId);
  let previous: HandoffTimelineRun | undefined;
  if (target !== undefined) {
    for (const run of runs) {
      if (
        run.ordinal >= target.ordinal ||
        run.status === "rolled_back" ||
        run.status === "queued" ||
        !shownRunIds.has(run.id)
      )
        continue;
      if (previous === undefined || run.ordinal > previous.ordinal) previous = run;
    }
  }

  const recordedSource = handoff.fromProviderInstanceIds.at(-1);
  return {
    from:
      previous?.modelSelection ??
      handoff.fromModelSelections?.at(-1) ??
      (recordedSource === undefined ? null : { instanceId: recordedSource }),
    to:
      target?.providerInstanceId === handoff.toProviderInstanceId
        ? target.modelSelection
        : { instanceId: handoff.toProviderInstanceId, model: handoff.toModel },
  };
}

export type SwitchNote = NonNullable<ReturnType<typeof resolveSwitchNote>>;

export function resolveSwitchNote(
  source: SwitchNoteSource,
  providers: ReadonlyArray<ServerProvider>,
) {
  const selection = resolveSwitchSelections(source);
  const from = selection.from === null ? null : resolveSwitchEndpoint(selection.from, providers);
  const to = resolveSwitchEndpoint(selection.to, providers);
  const handoffStatus = "handoff" in source ? source.handoff.status : null;
  const providerChanged = from !== null && from.instanceId !== to.instanceId;
  const modelChanged =
    to.modelName !== null &&
    (from === null ||
      (from.modelName !== null && normalizeLabel(from.modelName) !== normalizeLabel(to.modelName)));
  const effortChanged =
    from?.effort != null &&
    to.effort !== null &&
    (!modelChanged || (from.hasReasoningControl && to.hasReasoningControl)) &&
    normalizeLabel(from.effort) !== normalizeLabel(to.effort);
  if (!providerChanged && !modelChanged && !effortChanged && handoffStatus !== "failed") {
    return null;
  }

  const showAccountNames =
    providerChanged && from.provider !== undefined && from.provider.driver === to.provider?.driver;
  const present = (endpoint: typeof to) => ({
    ...endpoint,
    label: [
      showAccountNames ? endpoint.providerName : null,
      modelChanged ? endpoint.modelName : null,
      effortChanged ? endpoint.effort : null,
    ]
      .filter(Boolean)
      .join(" "),
  });
  return {
    from: from === null ? null : present(from),
    to: present(to),
    providerChanged,
    modelChanged,
    effortChanged,
    showAccountNames,
    handoffStatus,
  };
}

export function switchNoteDetails(note: SwitchNote, resolve: M) {
  const describe = (endpoint: SwitchNote["to"]) =>
    [endpoint.providerName, [endpoint.modelName, endpoint.effort].filter(Boolean).join(" ")]
      .filter(Boolean)
      .join(" · ");
  const title =
    note.handoffStatus === "failed"
      ? resolve(msg("Context handoff failed"))
      : note.handoffStatus === null
        ? resolve(msg("Model switch"))
        : resolve(msg("Context handoff"));
  const status =
    note.handoffStatus !== null && note.handoffStatus !== "failed"
      ? resolve(HANDOFF_STATUS_LABELS[note.handoffStatus])
      : null;
  return {
    title: status === null ? title : `${title} · ${status}`,
    transition: [note.from && describe(note.from), describe(note.to)].filter(Boolean).join(" → "),
  };
}

const HANDOFF_STATUS_LABELS = {
  idle: msg("Idle"),
  pending: msg("Pending"),
  running: msg("Running"),
  waiting: msg("Waiting"),
  completed: msg("Completed"),
  cancelled: msg("Cancelled"),
  interrupted: msg("Interrupted"),
};

function normalizeLabel(label: string) {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function resolveSwitchEndpoint(
  selection: SwitchSelection,
  providers: ReadonlyArray<ServerProvider>,
) {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  const model =
    selection.model === undefined
      ? undefined
      : provider?.models.find((candidate) => candidate.slug === selection.model);
  const modelName =
    model === undefined ? selection.model?.trim() || null : displaySwitchModelName(model, provider);
  const descriptor = model?.capabilities?.optionDescriptors?.find(isReasoningSelect);
  const effort =
    selection.model === undefined
      ? null
      : resolveEffort({ ...selection, model: selection.model }, descriptor);
  return {
    instanceId: selection.instanceId,
    provider,
    providerName: provider ? resolveProviderInstanceDisplayName(provider) : selection.instanceId,
    modelName,
    effort,
    hasReasoningControl: descriptor !== undefined || (model === undefined && effort !== null),
  };
}

function displaySwitchModelName(model: ServerProviderModel, provider: ServerProvider | undefined) {
  const shortName = model.shortName?.trim();
  let name = shortName || model.name.trim();
  const qualifier = model.subProvider?.trim();
  if (qualifier && normalizeLabel(name).startsWith(normalizeLabel(qualifier))) {
    const suffix = name.slice(qualifier.length);
    const unqualified = suffix.replace(/^(?:\s*[.:/-]\s*|\s+)/u, "");
    if (unqualified && unqualified !== suffix) name = unqualified;
  }
  if (shortName) return name;
  return (
    resolveModelShortName({ name: formatModelSlugName(name) }, provider?.driver) ??
    (name || model.slug)
  );
}

function resolveEffort(
  selection: ModelSelection,
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }> | undefined,
) {
  if (descriptor === undefined) {
    // Pi states its effort as `thinking`; the catalog would otherwise mark it a reasoning control.
    for (const id of [...REASONING_EFFORT_OPTION_IDS, "thinking"]) {
      const value = getModelSelectionStringOptionValue(selection, id)?.trim();
      if (value) return statedEffortLabel(value);
    }
    return null;
  }
  const value =
    getModelSelectionStringOptionValue(selection, descriptor.id) ??
    getProviderOptionCurrentValue(descriptor, selection);
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  const label = descriptor.options
    .find((option) => normalizeLabel(option.id) === normalizeLabel(trimmed))
    ?.label.trim();
  return label || statedEffortLabel(trimmed);
}

const statedEffortLabel = (value: string) =>
  value === DEFAULT_VARIANT_CHOICE_ID ? "Default" : value;
