import {
  isSlashCommandMessage,
  type ModelSelection,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ModelSwitch,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  getModelSelectionStringOptionValue,
  getProviderOptionCurrentValue,
} from "@t3tools/shared/model";
import { Atom } from "effect/reactivity";
import { msg, type Msg } from "gt-i18n";

import { isReasoningSelect } from "./modelTraits.ts";
import { resolveModelShortName } from "./providerClients.ts";
import type { EnvironmentThreadStructure, ThreadStructure } from "./state/models.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";
import { sameData } from "./state/sameData.ts";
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
  // A retry reuses the destination provider thread without setting contextHandoffId again.
  const from = projection.runs.findLast(
    (run) =>
      run.status !== "rolled_back" &&
      (run.startedAt !== null ||
        (!run.freshContext &&
          (run.status === "preparing" || run.status === "starting" || run.status === "running"))),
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

function resolveHandoffEndpoints(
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

export type ContextHandoffState =
  | "waiting"
  | "handing_off"
  | "delivered"
  | "delivered_later"
  | "not_delivered"
  | "failed";

export interface ContextHandoffPresentation {
  readonly state: ContextHandoffState;
  readonly tone: "neutral" | "warning" | "danger";
  /** A marked message; a client resolves it with `m()`/`useMessages()`. */
  readonly label: string | Msg;
}

type ContextHandoffDelivery = NonNullable<OrchestrationV2ContextHandoff["delivery"]>;

function runEndedUnsuccessfully(status: OrchestrationV2Run["status"] | undefined) {
  return status === "failed" || status === "cancelled" || status === "interrupted";
}

function resolveHandoffRun(
  projection: ThreadStructure | undefined,
  item: Extract<OrchestrationV2TurnItem, { type: "handoff" }>,
  handoff: OrchestrationV2ContextHandoff | undefined,
) {
  if (!projection || (handoff?.delivery && handoff.delivery.status !== "pending")) return undefined;
  const { runs, messages } = projection;
  const runId = handoff?.delivery?.runId ?? item.runId ?? handoff?.targetRunId;
  const target = runs.find((run) => run.id === runId);
  if (
    !target ||
    handoff?.status !== "ready" ||
    !(
      runEndedUnsuccessfully(target.status) ||
      (target.status === "completed" &&
        handoff.delivery === undefined &&
        isSlashCommandRun(target, messages))
    )
  ) {
    return target;
  }
  // ProviderTurnStartService carries undelivered handoffs on the same provider thread. A slash
  // command turn defers them, so it does not carry one; delivery.runId moves only once one does.
  let latest = target;
  for (const run of runs) {
    if (run.ordinal <= target.ordinal || run.status === "queued" || run.status === "rolled_back") {
      continue;
    }
    // A fresh session moves the thread to a new provider thread, so nothing carries it any more.
    // Like the server's context boundary, one cancelled before it started changes nothing.
    if (run.freshContext && !cancelledBeforeStart(run) && !isScheduledRun(run, projection)) {
      return null;
    }
    if (
      run.ordinal > latest.ordinal &&
      run.providerThreadId === handoff.toProviderThreadId &&
      !run.freshContext &&
      !isSlashCommandRun(run, messages)
    ) {
      latest = run;
    }
  }
  return latest;
}

const runMessage = (
  run: OrchestrationV2Run,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) => messages.find((candidate) => candidate.id === run.userMessageId);

function isSlashCommandRun(
  run: OrchestrationV2Run,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) {
  const message = runMessage(run, messages);
  return message !== undefined && isSlashCommandMessage(message);
}

const cancelledBeforeStart = (run: OrchestrationV2Run) =>
  run.status === "cancelled" &&
  run.startedAt === null &&
  run.restartContinuationOfRunId === undefined;

// A steering restart replaces userMessageId. Like the server's context boundary, prefer the
// run's original prompt, falling back to the current message when the prompt is off the page.
function isScheduledRun(run: OrchestrationV2Run, { visibleTurnItems, messages }: ThreadStructure) {
  let first: Extract<OrchestrationV2TurnItem, { type: "user_message" }> | undefined;
  let byMessage: boolean | undefined;
  for (const { item } of visibleTurnItems) {
    if (item.type !== "user_message") continue;
    const startsRun = item.inputIntent === "turn_start" || item.inputIntent === "queued_turn";
    if (startsRun && item.runId === run.id && (!first || item.ordinal < first.ordinal)) {
      first = item;
    }
    if (item.messageId === run.userMessageId) {
      byMessage ??= startsRun && item.scheduledTaskId !== undefined;
    }
  }
  if (first) return first.scheduledTaskId !== undefined;
  return byMessage ?? runMessage(run, messages)?.scheduledTaskId !== undefined;
}

export function makeContextHandoffRowAtom(input: {
  readonly item: OrchestrationV2TurnItem;
  readonly thread: Atom.Atom<EnvironmentThreadStructure | null>;
  readonly providers: Atom.Atom<ReadonlyArray<ServerProvider> | null>;
  readonly fallbackRuns?: ReadonlyArray<HandoffTimelineRun>;
}) {
  return Atom.make((get) => {
    const { item } = input;
    if (item.type !== "handoff") return null;
    const projection = get(input.thread)?.projection;
    const endpoints = resolveHandoffEndpoints(item, projection?.runs ?? input.fallbackRuns ?? []);
    const provider = get(input.providers)?.find(
      (entry) => entry.instanceId === endpoints.to.instanceId,
    );
    const handoff = projection?.contextHandoffs.find((entry) => entry.id === item.contextHandoffId);
    const targetRun = resolveHandoffRun(projection, item, handoff);
    return {
      endpoints,
      ...deriveContextHandoffPresentation({
        itemStatus: item.status,
        itemRunId: item.runId,
        delivery: handoff?.delivery,
        targetRun,
        deferred:
          targetRun?.status === "completed" &&
          isSlashCommandRun(targetRun, projection?.messages ?? []),
        targetName: provider
          ? resolveProviderInstanceDisplayName(provider)
          : (endpoints.to.model ?? endpoints.to.instanceId),
      }),
    };
  }).pipe(Atom.withEquality(sameData));
}

/**
 * What a handoff divider reports. Until delivery is recorded, the target run's status says whether
 * the handoff is under way or waiting for the next message.
 */
function deriveContextHandoffPresentation(input: {
  readonly itemStatus: OrchestrationV2TurnItem["status"];
  readonly itemRunId: OrchestrationV2TurnItem["runId"];
  readonly delivery: Pick<ContextHandoffDelivery, "status" | "runId"> | null | undefined;
  /** The run carrying the handoff: its own, or the later one a refusal moved it to. */
  readonly targetRun: { readonly status: OrchestrationV2Run["status"] } | null | undefined;
  /** The target run was a slash command, which leaves the handoff for the next turn. */
  readonly deferred?: boolean;
  /** The target endpoint's name, so a deferred handoff promises the provider that will carry it. */
  readonly targetName: string;
}): ContextHandoffPresentation {
  if (input.itemStatus === "failed") {
    return { state: "failed", tone: "danger", label: msg`Context handoff` };
  }
  const delivery = input.delivery;
  if (delivery != null && delivery.status !== "pending") {
    const carriedByItem =
      delivery.runId === undefined ||
      input.itemRunId === null ||
      delivery.runId === input.itemRunId;
    return carriedByItem
      ? { state: "delivered", tone: "neutral", label: msg`Context handed off` }
      : {
          state: "delivered_later",
          tone: "neutral",
          label: msg`Context handed off with your next message`,
        };
  }
  const status = input.targetRun?.status;
  if (status === "preparing" || status === "starting" || status === "running") {
    return { state: "handing_off", tone: "neutral", label: msg`Handing off context…` };
  }
  // The server carries an undelivered handoff onward once its run settles without delivering it,
  // however far that run got.
  return runEndedUnsuccessfully(status) ||
    (status === "completed" && (delivery?.status === "pending" || input.deferred === true))
    ? {
        state: "not_delivered",
        tone: "warning",
        label: msg`Context not delivered yet · goes with your next message to ${{ provider: input.targetName }}`,
      }
    : { state: "waiting", tone: "neutral", label: msg`Context handoff` };
}

export interface ModelSwitchChange {
  readonly modelChanged: boolean;
  /** Effort labels, set only when the effort changed. */
  readonly effort: { readonly from: string; readonly to: string } | null;
}

/**
 * What a recorded model switch visibly changed, or null when it changed neither the model nor the
 * effort. The composer omits an untouched effort, so an unset effort reads as the model's default.
 */
export function resolveModelSwitchChange(
  { from, to }: OrchestrationV2ModelSwitch,
  providers: ReadonlyArray<ServerProvider>,
): ModelSwitchChange | null {
  const modelsOf = (selection: ModelSelection) =>
    providers.find((provider) => provider.instanceId === selection.instanceId)?.models;
  const fromEffort = resolveEffort(from, modelsOf(from));
  const toEffort = resolveEffort(to, modelsOf(to));
  const modelChanged = from.model !== to.model;
  const effort =
    fromEffort && toEffort && fromEffort.value !== toEffort.value
      ? { from: fromEffort.label, to: toEffort.label }
      : null;
  return modelChanged || effort ? { modelChanged, effort } : null;
}

/**
 * The note under the message that switched models, such as `GPT-5 → Mini` or `Medium → High`,
 * or null when the switch changed nothing visible.
 */
export function resolveModelSwitchLabel(
  modelSwitch: OrchestrationV2ModelSwitch,
  providers: ReadonlyArray<ServerProvider>,
  displayModelName: (model: ServerProviderModel, provider: ServerProvider | undefined) => string = (
    model,
    provider,
  ) => resolveModelShortName(model, provider?.driver) ?? model.name,
): string | null {
  const change = resolveModelSwitchChange(modelSwitch, providers);
  if (change === null) return null;
  const nameOf = (selection: ModelSelection) => {
    const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
    const model = provider?.models.find((candidate) => candidate.slug === selection.model);
    return model ? displayModelName(model, provider) : selection.model;
  };
  const describe = (selection: ModelSelection, effort: string | undefined) =>
    [change.modelChanged ? nameOf(selection) : null, effort].filter(Boolean).join(" ");
  return `${describe(modelSwitch.from, change.effort?.from)} → ${describe(modelSwitch.to, change.effort?.to)}`;
}

/** The composer's reasoning control for the model; stated values only when the catalog lacks it. */
function resolveEffort(
  selection: ModelSelection,
  models: ReadonlyArray<ServerProviderModel> | undefined,
): { readonly value: string; readonly label: string } | undefined {
  const model = models?.find((candidate) => candidate.slug === selection.model);
  if (model === undefined) {
    const value = REASONING_EFFORT_OPTION_IDS.map((id) =>
      getModelSelectionStringOptionValue(selection, id),
    ).find((candidate) => candidate !== undefined);
    return value === undefined ? undefined : { value, label: statedEffortLabel(value) };
  }
  const descriptor = model.capabilities?.optionDescriptors?.find(isReasoningSelect);
  if (descriptor === undefined) return undefined;
  const value =
    getModelSelectionStringOptionValue(selection, descriptor.id) ??
    getProviderOptionCurrentValue(descriptor, selection);
  if (typeof value !== "string") return undefined;
  return {
    value,
    label:
      descriptor.options.find((option) => option.id === value)?.label ?? statedEffortLabel(value),
  };
}

const statedEffortLabel = (value: string) =>
  value === DEFAULT_VARIANT_CHOICE_ID ? "Default" : value;
