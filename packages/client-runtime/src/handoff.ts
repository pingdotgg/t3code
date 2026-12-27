import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ModelSwitch,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  getProviderOptionCurrentValue,
} from "@t3tools/shared/model";
import { mSource, msg, type M } from "gt-i18n";

import { getDescriptorStringValue, isReasoningSelect, serviceTierSpeed } from "./modelTraits.ts";
import { resolveModelShortName } from "./providerClients.ts";
import type { ThreadStructure } from "./state/models.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";
import { REASONING_EFFORT_OPTION_IDS } from "./state/threadExecution.ts";

export type HandoffTimelineRun = Pick<
  OrchestrationV2Run,
  "id" | "ordinal" | "providerInstanceId" | "modelSelection"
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

type SwitchLabels = { readonly from: string; readonly to: string };

export interface ModelSwitchChange {
  readonly modelChanged: boolean;
  readonly effort: SwitchLabels | null;
  readonly provider?: SwitchLabels;
  readonly speed?: SwitchLabels;
}

function distinctLabels(from: string, to: string, fromId: string, toId: string): SwitchLabels {
  return from === to ? { from: fromId, to: toId } : { from, to };
}

/** Compare the choices on the two runs, including defaults the composer left implicit. */
export function resolveModelSwitchChange(
  { from, to }: OrchestrationV2ModelSwitch,
  providers: ReadonlyArray<ServerProvider>,
  resolve: M = mSource,
): ModelSwitchChange | null {
  const source = providers.find((provider) => provider.instanceId === from.instanceId);
  const target = providers.find((provider) => provider.instanceId === to.instanceId);
  const modelChanged = from.model !== to.model;
  const provider =
    from.instanceId !== to.instanceId
      ? distinctLabels(
          source ? resolveProviderInstanceDisplayName(source) : from.instanceId,
          target ? resolveProviderInstanceDisplayName(target) : to.instanceId,
          from.instanceId,
          to.instanceId,
        )
      : null;
  const fromModel = source?.models.find((model) => model.slug === from.model);
  const toModel = target?.models.find((model) => model.slug === to.model);
  const fallback =
    modelChanged || provider
      ? undefined
      : { value: DEFAULT_VARIANT_CHOICE_ID, label: resolve(msg("Default")) };
  const fromEffort = resolveEffort(from, fromModel, resolve) ?? fallback;
  const toEffort = resolveEffort(to, toModel, resolve) ?? fallback;
  const effort =
    fromEffort && toEffort && fromEffort.value !== toEffort.value
      ? distinctLabels(fromEffort.label, toEffort.label, fromEffort.value, toEffort.value)
      : null;
  const fromSpeed = resolveSpeed(from, fromModel, resolve);
  const toSpeed = resolveSpeed(to, toModel, resolve);
  const speed =
    fromSpeed.value !== toSpeed.value
      ? distinctLabels(fromSpeed.label, toSpeed.label, fromSpeed.value, toSpeed.value)
      : null;
  if (!modelChanged && !provider && !effort && !speed) return null;
  return { modelChanged, effort, ...(provider ? { provider } : {}), ...(speed ? { speed } : {}) };
}

/** The note on the first message that used the new selection. */
export function resolveModelSwitchLabel(
  modelSwitch: OrchestrationV2ModelSwitch,
  providers: ReadonlyArray<ServerProvider>,
  resolve: M = mSource,
  displayModelName: (model: ServerProviderModel, provider: ServerProvider | undefined) => string = (
    model,
    provider,
  ) => resolveModelShortName(model, provider?.driver) ?? model.name,
): string | null {
  const change = resolveModelSwitchChange(modelSwitch, providers, resolve);
  if (change === null) return null;
  const nameOf = (selection: ModelSelection) => {
    const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
    const model = provider?.models.find((candidate) => candidate.slug === selection.model);
    return model ? displayModelName(model, provider) : selection.model;
  };
  const { from, to } = modelSwitch;
  const model = change.modelChanged
    ? distinctLabels(nameOf(from), nameOf(to), from.model, to.model)
    : null;
  const describe = (side: "from" | "to") =>
    [change.provider?.[side], model?.[side], change.effort?.[side], change.speed?.[side]]
      .filter(Boolean)
      .join(" ");
  return `${describe("from")} → ${describe("to")}`;
}

function resolveSpeed(
  selection: ModelSelection,
  model: ServerProviderModel | undefined,
  resolve: M,
) {
  const descriptor = model?.capabilities?.optionDescriptors?.find(({ id }) => id === "serviceTier");
  const tier = descriptor?.type === "select" ? descriptor : null;
  const fast = getModelSelectionBooleanOptionValue(selection, "fastMode");
  const id =
    getModelSelectionStringOptionValue(selection, "serviceTier") ??
    (fast === undefined ? getDescriptorStringValue(tier) : fast ? "fast" : "default") ??
    "default";
  const choice = tier?.options.find((option) => option.id === id);
  const speed = serviceTierSpeed(choice ?? { id, label: id });
  const value = speed ?? id;
  if (choice) return { value, label: choice.label };
  if (value === "fast") return { value, label: resolve(msg({ context: "speed tier" })`Fast`) };
  if (value === "default")
    return { value, label: resolve(msg({ context: "speed tier" })`Standard`) };
  return { value, label: value === "ultrafast" ? resolve(msg("Ultrafast")) : value };
}

/** The composer's reasoning control for the model; stated values only when the catalog lacks it. */
function resolveEffort(
  selection: ModelSelection,
  model: ServerProviderModel | undefined,
  resolve: M,
): { readonly value: string; readonly label: string } | undefined {
  const descriptor = model?.capabilities?.optionDescriptors?.find(isReasoningSelect);
  if (descriptor === undefined) {
    const value = REASONING_EFFORT_OPTION_IDS.map((id) =>
      getModelSelectionStringOptionValue(selection, id),
    ).find((candidate) => candidate !== undefined);
    return value === undefined ? undefined : { value, label: statedEffortLabel(value, resolve) };
  }
  const value =
    getModelSelectionStringOptionValue(selection, descriptor.id) ??
    getProviderOptionCurrentValue(descriptor, selection);
  if (typeof value !== "string") return undefined;
  return {
    value,
    label:
      descriptor.options.find((option) => option.id === value)?.label ??
      statedEffortLabel(value, resolve),
  };
}

const statedEffortLabel = (value: string, resolve: M) =>
  value === DEFAULT_VARIANT_CHOICE_ID ? resolve(msg("Default")) : value;
