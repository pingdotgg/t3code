import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ModelSwitch,
  OrchestrationV2Run,
  OrchestrationV2TurnChanges,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import {
  DEFAULT_VARIANT_CHOICE_ID,
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  getProviderOptionCurrentValue,
  getProviderOptionStatedValue,
} from "@t3tools/shared/model";
import { mSource, msg, type M } from "gt-i18n";

import {
  getDescriptorStringValue,
  isReasoningSelect,
  providerOptionName,
  serviceTierSpeed,
} from "./modelTraits.ts";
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
  return canContinueConversation(from.instanceId, selection.instanceId, providers)
    ? null
    : { from: [from], to: selection };
}

/** Whether `to` resumes a conversation held by `from`, instead of starting its own. */
export function canContinueConversation(
  from: ProviderInstanceId,
  to: ProviderInstanceId,
  providers: ReadonlyArray<ServerProvider>,
): boolean {
  if (from === to) return true;
  const source = providers.find((provider) => provider.instanceId === from);
  const target = providers.find((provider) => provider.instanceId === to);
  return (
    source?.continuation?.groupKey !== undefined &&
    source.driver === target?.driver &&
    source.continuation.groupKey === target.continuation?.groupKey
  );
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
  readonly options?: ReadonlyArray<{ id: string; label: string }>;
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
  const options = otherOptionChanges(from, to, fromModel, toModel, resolve);
  if (!modelChanged && !provider && !effort && !speed && !options.length) return null;
  return {
    modelChanged,
    effort,
    ...(provider && { provider }),
    ...(speed && { speed }),
    ...(options.length && { options }),
  };
}

function otherOptionChanges(
  from: ModelSelection,
  to: ModelSelection,
  source: ServerProviderModel | undefined,
  target: ServerProviderModel | undefined,
  resolve: M,
) {
  const descriptor = (model: ServerProviderModel | undefined, id: string) =>
    model?.capabilities?.optionDescriptors?.find((option) => option.id === id);
  const choice = (selection: ModelSelection, option: ReturnType<typeof descriptor>, id: string) => {
    const value =
      getProviderOptionStatedValue(id, selection) ??
      getProviderOptionCurrentValue(option, selection);
    const saved =
      id === "contextWindow" && typeof value === "string" && /^\d+[km]$/i.test(value)
        ? value.toUpperCase()
        : value;
    const label =
      saved === undefined
        ? resolve(msg("Default"))
        : typeof saved === "boolean"
          ? resolve(saved ? msg("On") : msg("Off"))
          : option?.type === "select"
            ? (option.options.find((row) => row.id === value)?.label ?? saved)
            : saved;
    return { value, label };
  };
  const labels: Array<{ id: string; label: string }> = [];
  const effortIds = [source, target].map(
    (model) => model?.capabilities?.optionDescriptors?.find(isReasoningSelect)?.id,
  );
  const ids = new Set([...(from.options ?? []), ...(to.options ?? [])].map((option) => option.id));
  for (const id of ids) {
    const before = descriptor(source, id);
    const after = descriptor(target, id);
    if (
      id === "fastMode" ||
      id === "serviceTier" ||
      effortIds.includes(id) ||
      (!before && !after && REASONING_EFFORT_OPTION_IDS.includes(id))
    )
      continue;
    const a = choice(from, before, id);
    const b = choice(to, after, id);
    if (a.value === b.value) continue;
    const label = after?.label ?? before?.label ?? providerOptionName(id, resolve);
    const pair = distinctLabels(
      a.label,
      b.label,
      String(a.value ?? a.label),
      String(b.value ?? b.label),
    );
    labels.push({ id, label: [label, pair.from, "→", pair.to].join(" ") });
  }
  return labels;
}

export type TurnChangeNote = Pick<
  Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
  "modelSwitch" | "turnChanges"
>;

export function turnChangeNote(
  item: (TurnChangeNote & { readonly type: string }) | undefined,
): TurnChangeNote | undefined {
  return item?.type === "user_message" && (item.modelSwitch || item.turnChanges) ? item : undefined;
}

const permissions = {
  "approval-required": msg({ context: "permission mode, agent asks before acting" })`Supervised`,
  "auto-accept-edits": msg("Auto-accept edits"),
  auto: msg({ context: "permission mode, provider approves routine actions" })`Auto`,
  "full-access": msg("Full access"),
};
const goalLabels = {
  active: msg("Goal set"),
  paused: msg("Goal paused"),
  blocked: msg("Goal blocked"),
  usage_limited: msg("Goal hit a usage limit"),
  budget_limited: msg("Goal reached its token budget"),
  complete: msg("Goal complete"),
};

function windowSize(value: number) {
  return value % 1_000_000 === 0
    ? String(value / 1_000_000) + "M"
    : value % 1000 === 0
      ? String(value / 1000) + "K"
      : String(value);
}

function contextLabels(changes: OrchestrationV2TurnChanges, resolve: M) {
  const labels: string[] = [];
  const { interactionMode, runtimeMode, branch, version, window, reportedModel } = changes;
  if (interactionMode)
    labels.push(
      interactionMode
        .map((mode) => resolve(mode === "plan" ? msg("Plan") : msg("Default")))
        .join(" → "),
    );
  if (runtimeMode) labels.push(runtimeMode.map((mode) => resolve(permissions[mode])).join(" → "));
  if (reportedModel) {
    const [requested, reported] = reportedModel;
    labels.push(
      "⚠ " + resolve(msg`Requested ${{ requested }} · Provider reported ${{ reported }}`),
    );
  }
  if (changes.instructions) labels.push(resolve(msg("Instructions changed")));
  if (changes.skills) labels.push(resolve(msg("Skills changed")));
  const toolName = (id: string) =>
    id === "preview"
      ? resolve(msg("Browser"))
      : id === "device"
        ? resolve(msg("Device"))
        : id.startsWith("mcp:") || id.startsWith("off:")
          ? "MCP " + id.slice(4)
          : id;
  if (changes.enabledTools) labels.push("+ " + changes.enabledTools.map(toolName).join(", "));
  if (changes.disabledTools) labels.push("− " + changes.disabledTools.map(toolName).join(", "));
  if (window)
    labels.push([resolve(msg("Context window")), window.map(windowSize).join(" → ")].join(" "));
  if (branch)
    labels.push(
      [
        resolve(msg("Branch")),
        branch.map((value) => value ?? resolve(msg("None"))).join(" → "),
      ].join(" "),
    );
  if (changes.workspace) labels.push(resolve(msg("Workspace changed")));
  if (changes.environment) labels.push(resolve(msg("Machine changed")));
  if (changes.goals)
    labels.push(
      changes.goals
        .map((goal) => resolve(goal ? goalLabels[goal] : msg("Goal cleared")))
        .join(" → "),
    );
  if (version) labels.push([resolve(msg("Provider version")), version.join(" → ")].join(" "));
  return labels;
}

/** One note per affected prompt. A handoff already names its providers and models. */
export function resolveTurnChangeLabel(
  note: TurnChangeNote,
  providers: ReadonlyArray<ServerProvider>,
  resolve: M = mSource,
  displayModelName: (model: ServerProviderModel, provider: ServerProvider | undefined) => string = (
    model,
    provider,
  ) => resolveModelShortName(model, provider?.driver) ?? model.name,
): string | null {
  const extra = note.turnChanges ? contextLabels(note.turnChanges, resolve) : [];
  const modelSwitch = note.modelSwitch ?? note.turnChanges?.handoffOptions;
  const change = modelSwitch && resolveModelSwitchChange(modelSwitch, providers, resolve);
  if (!modelSwitch || !change) return extra.join(" · ") || null;
  const nameOf = (selection: ModelSelection) => {
    const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
    const model = provider?.models.find((candidate) => candidate.slug === selection.model);
    return model ? displayModelName(model, provider) : selection.model;
  };
  const { from, to } = modelSwitch;
  const model =
    note.modelSwitch && change.modelChanged
      ? distinctLabels(nameOf(from), nameOf(to), from.model, to.model)
      : null;
  const describe = (side: "from" | "to") =>
    [
      note.modelSwitch && change.provider?.[side],
      model?.[side],
      change.effort?.[side],
      change.speed?.[side],
    ]
      .filter(Boolean)
      .join(" ");
  const selection = describe("from") ? [describe("from"), describe("to")].join(" → ") : null;
  const optionLabels =
    change.options?.flatMap(({ id, label }) =>
      id === "contextWindow" && note.turnChanges?.window ? [] : [label],
    ) ?? [];
  return [selection, ...optionLabels, ...extra].filter(Boolean).join(" · ") || null;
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
