import {
  CommandId,
  ManualStepReviewError,
  ManualStepsListError,
  ManualStepStartChatError,
  ThreadId,
  WS_METHODS,
  type AutomationRepair,
  type DetectedManualStep,
  type DetectedManualStepsResult,
  type EnvironmentId,
  type MachineMemoryStarvation,
  type ManualStep,
  type ManualStepDecision,
  type ManualStepKind,
  type ManualStepReason,
  type ManualStepReview,
  type ManualStepReviewFailure,
  type ManualStepReviewInput,
  type ManualStepSolution,
  type ManualStepStartChatInput,
  type ManualStepsListFailure,
  type ManualStepsListResult,
  type ManualStepStartChatFailure,
  type ScopedThreadRef,
  type ServerConfig,
} from "@t3tools/contracts";
import { getActiveLanguage, msg, t, tn, type Message } from "@t3tools/shared/i18n";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createWritableQueryAtomFamily,
} from "./runtime.ts";

const LIST_REFRESH_MS = 5 * 60_000;

interface ManualStepsReadFailure {
  readonly status: "failed";
  readonly reason: ManualStepsListFailure | "offline";
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly cachedSteps?: ReadonlyArray<ManualStep>;
}

interface ManualStepsCoverage {
  readonly read: number;
  readonly total: number;
  readonly oldestReadAt: string | null;
}

export function manualStepsCoverageText(coverage: ManualStepsCoverage, nowMs: number) {
  const { read, total, oldestReadAt } = coverage;
  if (total === 0) return null;
  const ageMs = oldestReadAt === null ? NaN : nowMs - Date.parse(oldestReadAt);
  if (!Number.isFinite(ageMs)) return t("{read}/{total} machines read", { read, total });
  const minutes = Math.max(0, Math.floor(ageMs / 60_000));
  return ageMs >= 2 * LIST_REFRESH_MS
    ? t("{read}/{total} machines read · stale · oldest read {minutes} min ago", {
        read,
        total,
        minutes,
      })
    : t("{read}/{total} machines read · oldest read {minutes} min ago", { read, total, minutes });
}

/** One machine's answer. `offline` covers a server that could not be asked. */
export type ManualStepsSource =
  | { readonly status: "loading" }
  | { readonly status: "not-connected" }
  | {
      readonly status: "listed";
      readonly checkedAt: string;
      readonly steps: ReadonlyArray<ManualStep>;
      /** Set when this machine serves `manualSteps.review` and this client may ask it. */
      readonly reviewEnvironmentId?: EnvironmentId;
    }
  | ManualStepsReadFailure;

/** One machine's answer to `manualSteps.detected`. */
export type DetectedManualStepsSource =
  | { readonly status: "loading" }
  | {
      readonly status: "listed";
      readonly environmentId: EnvironmentId;
      readonly steps: ReadonlyArray<DetectedManualStep>;
    }
  | { readonly status: "failed" };

/** A step a machine found on its own, with the environment whose settings fix it. */
export interface DetectedManualStepEntry {
  readonly environmentId: EnvironmentId;
  readonly step: DetectedManualStep;
}

/** A machine this client may start a step's chat on, under the name its environment carries. */
export interface ManualStepChatHost {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
}

/**
 * A step's start that has not reported success. Its response can be lost after the chat started,
 * so the same decision is sent again under the same command id, which the server replays.
 */
export interface ManualStepStartAttempt {
  readonly environmentId: EnvironmentId;
  readonly decision: ManualStepDecision;
  readonly commandId: CommandId;
  /** On its way: nothing else is sent for the step until it settles. */
  readonly inFlight: boolean;
}

/** What this session knows about the chats it started for one step. */
export interface ManualStepStart {
  readonly attempt: ManualStepStartAttempt | null;
  /** The newest chat whose start reported success. */
  readonly chat: ScopedThreadRef | null;
}

const NO_START: ManualStepStart = { attempt: null, chat: null };

export const sameManualStepDecision = (left: ManualStepDecision, right: ManualStepDecision) =>
  JSON.stringify(left) === JSON.stringify(right);

/** Choosing a suggested solution decides exactly what its card shows. */
export const manualStepSolutionDecision = (solution: ManualStepSolution): ManualStepDecision => ({
  _tag: "Solution",
  title: solution.title,
  detail: solution.detail,
  ...(solution.command === undefined ? {} : { command: solution.command }),
});

/** The request that starts a step's chat; `creationSource` is absent on web. */
export const manualStepStartChatInput = (
  step: ManualStep,
  decision: ManualStepDecision,
  commandId: CommandId,
  creationSource?: ManualStepStartChatInput["creationSource"],
): ManualStepStartChatInput => ({
  commandId,
  ...(creationSource === undefined ? {} : { creationSource }),
  step: {
    threadId: step.threadId,
    title: step.title,
    step: step.step,
    kind: step.kind,
    machine: step.machine,
    url: step.url,
  },
  decision,
});

/** The chat an attempt starts: its thread takes the command's id. */
export const manualStepAttemptChat = (attempt: ManualStepStartAttempt): ScopedThreadRef => ({
  environmentId: attempt.environmentId,
  threadId: ThreadId.make(attempt.commandId),
});

/**
 * The state after the user chooses `decision`, or null while a start is on its way, when nothing
 * may be sent. An unfinished attempt of the same decision for the same machine is sent again under
 * its own id. `attemptStarted` says the thread list shows that attempt's chat with its message:
 * it went through, so it becomes the step's chat and this choice starts another one.
 */
export function beginManualStepStart(
  state: ManualStepStart,
  target: { readonly environmentId: EnvironmentId; readonly decision: ManualStepDecision },
  options: { readonly attemptStarted: boolean; readonly newId: () => string },
): ManualStepStart | null {
  const { attempt } = state;
  if (attempt?.inFlight) return null;
  if (
    attempt !== null &&
    !options.attemptStarted &&
    attempt.environmentId === target.environmentId &&
    sameManualStepDecision(attempt.decision, target.decision)
  ) {
    return { ...state, attempt: { ...attempt, inFlight: true } };
  }
  return {
    chat: attempt !== null && options.attemptStarted ? manualStepAttemptChat(attempt) : state.chat,
    attempt: { ...target, commandId: CommandId.make(options.newId()), inFlight: true },
  };
}

/** The state after the start sent under `commandId` settled: with its chat, or null when it failed. */
export function settleManualStepStart(
  state: ManualStepStart,
  commandId: CommandId,
  threadId: ThreadId | null,
): ManualStepStart {
  const { attempt } = state;
  if (attempt?.commandId !== commandId) return state;
  return threadId === null
    ? { ...state, attempt: { ...attempt, inFlight: false } }
    : { attempt: null, chat: { environmentId: attempt.environmentId, threadId } };
}

export interface ManualStepGroup {
  readonly machine: string;
  /** The Waiting steps from ThreadPage. */
  readonly steps: ReadonlyArray<ManualStep>;
  /** Sign-ins this machine's server noticed itself, most urgent first. */
  readonly detected: ReadonlyArray<DetectedManualStepEntry>;
}

/** Waiting steps that share a root cause, from any machine, shown as one item. */
export interface ManualStepClass {
  readonly classKey: string;
  /** `needs-you` when any of its steps is a money decision. */
  readonly kind: ManualStepKind;
  readonly reason?: ManualStepReason;
  readonly probe?: string;
  readonly blockedBy?: string;
  /** Most urgent first. */
  readonly steps: ReadonlyArray<ManualStep>;
  /** By name. */
  readonly machines: ReadonlyArray<string>;
}

export type ManualStepsView =
  | { readonly status: "loading" }
  /** No machine has a ThreadPage token. */
  | { readonly status: "not-connected" }
  | {
      readonly status: "listed";
      readonly groups: ReadonlyArray<ManualStepGroup>;
      /** Classes with two or more steps; their steps are not in `groups`. */
      readonly classes: ReadonlyArray<ManualStepClass>;
      /** Items to do: each class once, every other step, sign-in and failed read. */
      readonly count: number;
      readonly readFailures: ReadonlyArray<ManualStepsReadFailure>;
      readonly coverage: ManualStepsCoverage;
      /**
       * The one machine that reviews every ThreadPage step for this user: the lowest environment id
       * among those that are connected, list, serve reviews and let this client ask. Null when
       * there is none.
       */
      readonly reviewEnvironmentId: EnvironmentId | null;
      /** By environment id, so every client picks the same one of two that share a name. */
      readonly chatHosts: ReadonlyArray<ManualStepChatHost>;
    };

/** Every ThreadPage step a listed view holds, in classes or with their machine. */
export const listedManualSteps = (
  view: Extract<ManualStepsView, { status: "listed" }>,
): ReadonlyArray<ManualStep> => [
  ...view.classes.flatMap((entry) => entry.steps),
  ...view.groups.flatMap((group) => group.steps),
];

const REASON_LABELS: Record<ManualStepReason, Message> = {
  money: msg("Money"),
  "bot-check": msg("Bot check"),
  legal: msg("Legal requirement"),
  hardware: msg("Hardware"),
  "break-glass": msg("Break-glass"),
};

/** A class key is data the filer writes, such as `host-admin`; it reads as "Host admin". */
export function manualStepClassName(classKey: string): string {
  const words = classKey.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toLocaleUpperCase() + words.slice(1);
}

/** The line under a class's name: why it needs a person, its steps and machines, and its root cause. */
export function manualStepClassDetails(entry: ManualStepClass): ReadonlyArray<string> {
  return [
    ...(entry.reason === undefined ? [] : [t(REASON_LABELS[entry.reason])]),
    tn(entry.steps.length, "{count} step", "{count} steps"),
    entry.machines.join(", "),
    ...(entry.blockedBy === undefined ? [] : [t("Blocked by {item}", { item: entry.blockedBy })]),
    ...(entry.probe === undefined ? [] : [t("Closes when {probe} passes", { probe: entry.probe })]),
  ];
}

/** A machine whose scheduled runs memory has refused for an hour. */
export type MemoryStarvationEntry = MachineMemoryStarvation & {
  readonly environmentId: EnvironmentId;
};

export interface ManualStepsState {
  readonly repairs?: ReadonlyArray<AutomationRepair & { readonly environmentId: EnvironmentId }>;
  readonly memoryStarvations?: ReadonlyArray<MemoryStarvationEntry>;
  readonly view: ManualStepsView;
  /** A machine is reading ThreadPage now, on open, on a timer or on Refresh. */
  readonly refreshing: boolean;
}

const FAILURE_MESSAGES: Record<ManualStepsListFailure | "offline", Message> = {
  "token-rejected": msg("ThreadPage refused the token. Save a new one in Settings."),
  "token-unreadable": msg(
    "Could not read the ThreadPage token from its secret provider. Check it in Settings.",
  ),
  "access-denied": msg(
    "The ThreadPage token cannot read threads. Give its connection Read access.",
  ),
  paused: msg(
    "The ThreadPage connection is paused. Resume it in ThreadPage Settings, Connections.",
  ),
  "rate-limited": msg("ThreadPage is busy. Try again in a minute."),
  "no-inbox": msg("The ThreadPage token sees no Machine inbox folder."),
  unreachable: msg("Could not reach ThreadPage."),
  offline: msg("Could not reach the machine that reads ThreadPage."),
};

export const manualStepsFailureMessage = (reason: ManualStepsListFailure | "offline") =>
  t(FAILURE_MESSAGES[reason]);

export type ManualStepReviewProblem = ManualStepReviewFailure | "offline";

const REVIEW_FAILURE_MESSAGES: Record<ManualStepReviewProblem, Message> = {
  ...FAILURE_MESSAGES,
  offline: msg("Could not reach the machine that reviews steps."),
  "not-connected": msg("ThreadPage is not connected on the machine that reviews steps."),
  "not-found": msg("This step is no longer waiting in ThreadPage."),
  "generation-failed": msg("The review could not be written. Try again."),
};

export const manualStepReviewFailureMessage = (reason: ManualStepReviewProblem) =>
  t(REVIEW_FAILURE_MESSAGES[reason]);

/**
 * One machine under the names its ThreadPage folder and its server carry, which differ in case,
 * spaces and separators ("MacBook-Pro-Andrii", "MacBook Pro - Andrii"; "Zoro-VPS", "zoro-vps").
 */
export const machineKey = (machine: string) => machine.toLocaleLowerCase().replace(/[\s._-]+/g, "");

export type ManualStepStartChatProblem =
  | ManualStepStartChatFailure
  | "auto-unsupported"
  | "offline";

const START_CHAT_FAILURE_MESSAGES: Record<ManualStepStartChatProblem, Message> = {
  "auto-unsupported": msg(
    "That machine does not support quota-aware Auto. Choose a provider model in its settings, then try again.",
  ),
  "no-model": msg(
    "No provider account on that machine is signed in. Sign in to one, then choose again.",
  ),
  "launch-failed": msg("The chat could not be started. Try again."),
  offline: msg("Could not reach the machine that runs the chat."),
};

const isManualStepStartChatError = Schema.is(ManualStepStartChatError);

/** Why a step's chat did not start, from the failed command's cause. */
export function manualStepStartChatFailureMessage(cause: Cause.Cause<unknown>): string {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (!isManualStepStartChatError(error)) return t(START_CHAT_FAILURE_MESSAGES.offline);
  const reason = error.quotaAwareAutoUnsupported === true ? "auto-unsupported" : error.reason;
  return t(START_CHAT_FAILURE_MESSAGES[reason]);
}

/**
 * Where a step's chat runs: only on the machine whose pending list holds the step, because only
 * that machine can do the work. Null when this client is not connected to it; the step then
 * stays on its list for that machine's Machine inbox, and no other machine runs it.
 */
export function manualStepChatHost(
  view: { readonly chatHosts: ReadonlyArray<ManualStepChatHost> },
  machine: string,
): ManualStepChatHost | null {
  const key = machineKey(machine);
  return view.chatHosts.find((host) => machineKey(host.machine) === key) ?? null;
}

const byUrgency = (left: ManualStep, right: ManualStep) =>
  Number(right.kind === "needs-you") - Number(left.kind === "needs-you") ||
  right.updatedAt.localeCompare(left.updatedAt) ||
  left.title.localeCompare(right.title);

const DETECTED_KIND_ORDER: Record<DetectedManualStep["kind"], number> = {
  "login-expired": 0,
  "signed-out": 1,
  "connected-app-cap": 2,
  "login-expiring": 3,
  "mcp-needs-auth": 4,
};

export const byDetectedUrgency = (left: DetectedManualStepEntry, right: DetectedManualStepEntry) =>
  DETECTED_KIND_ORDER[left.step.kind] - DETECTED_KIND_ORDER[right.step.kind] ||
  (left.step.accountName ?? left.step.driver).localeCompare(
    right.step.accountName ?? right.step.driver,
  ) ||
  left.step.instanceId.localeCompare(right.step.instanceId) ||
  (left.step.serverName ?? "").localeCompare(right.step.serverName ?? "");

/** Every machine reads the same ThreadPage lists, so a step can arrive from several; it shows once. */
function latestByThread(steps: ReadonlyArray<ManualStep>): ReadonlyArray<ManualStep> {
  const byThread = new Map<string, ManualStep>();
  for (const step of steps) {
    const known = byThread.get(step.threadId);
    if (known === undefined || step.updatedAt > known.updatedAt) byThread.set(step.threadId, step);
  }
  return [...byThread.values()];
}

/**
 * Steps of one class share a root cause, so two or more of them, from any machine, collapse into
 * one item. A class of one stays with its machine.
 */
function classifyManualSteps(steps: ReadonlyArray<ManualStep>): {
  readonly classes: ReadonlyArray<ManualStepClass>;
  readonly unclassed: ReadonlyArray<ManualStep>;
} {
  const byClass = new Map<string, ManualStep[]>();
  for (const step of steps) {
    const key = step.classKey;
    if (key === undefined) continue;
    byClass.set(key, [...(byClass.get(key) ?? []), step]);
  }
  const classes: ManualStepClass[] = [];
  for (const [classKey, members] of byClass) {
    if (members.length < 2) continue;
    const ordered = [...members].sort(byUrgency);
    // The newest step that names a reason, probe or root cause speaks for the class.
    const newestFirst = [...members].sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt),
    );
    const reason = newestFirst.find((step) => step.reason !== undefined)?.reason;
    const probe = newestFirst.find((step) => step.probe !== undefined)?.probe;
    const blockedBy = newestFirst.find((step) => step.blockedBy !== undefined)?.blockedBy;
    classes.push({
      classKey,
      kind: ordered.some((step) => step.kind === "needs-you") ? "needs-you" : "hands-on",
      ...(reason === undefined ? {} : { reason }),
      ...(probe === undefined ? {} : { probe }),
      ...(blockedBy === undefined ? {} : { blockedBy }),
      steps: ordered,
      machines: [...new Set(ordered.map((step) => step.machine))].sort((left, right) =>
        left.localeCompare(right),
      ),
    });
  }
  const collapsed = new Set(classes.map((entry) => entry.classKey));
  return {
    classes: classes.sort(
      (left, right) =>
        Number(right.kind === "needs-you") - Number(left.kind === "needs-you") ||
        right.steps.length - left.steps.length ||
        left.classKey.localeCompare(right.classKey),
    ),
    unclassed: steps.filter((step) => !collapsed.has(step.classKey ?? "")),
  };
}

/**
 * Machines are grouped with money decisions first, then by name; inside a group money decisions
 * come first, then the most recently updated.
 */
function groupManualSteps(
  steps: ReadonlyArray<ManualStep>,
  detected: ReadonlyArray<DetectedManualStepEntry>,
): ReadonlyArray<ManualStepGroup> {
  // A ThreadPage folder and a server label can spell one machine differently; see machineKey.
  // ThreadPage steps come first, so the folder's spelling names the group.
  const byMachine = new Map<
    string,
    { machine: string; steps: ManualStep[]; detected: DetectedManualStepEntry[] }
  >();
  const machineOf = (machine: string) => {
    const key = machineKey(machine);
    const known = byMachine.get(key);
    if (known !== undefined) return known;
    const created = { machine, steps: [], detected: [] };
    byMachine.set(key, created);
    return created;
  };
  for (const step of steps) machineOf(step.machine).steps.push(step);
  for (const entry of detected) machineOf(entry.step.machine).detected.push(entry);
  const groups = [...byMachine.values()].map(({ machine, ...found }) => ({
    machine,
    steps: found.steps.sort(byUrgency),
    detected: found.detected.sort(byDetectedUrgency),
  }));
  const hasMoney = (group: ManualStepGroup) =>
    group.steps.some((step) => step.kind === "needs-you");
  return groups.sort(
    (left, right) =>
      Number(hasMoney(right)) - Number(hasMoney(left)) || left.machine.localeCompare(right.machine),
  );
}

/**
 * Identifies a detected step: the server that found it plus its id. Two servers can share a
 * display label (a production and a development server on one machine), so the label is no identity.
 */
export const detectedManualStepKey = (entry: DetectedManualStepEntry) =>
  `${entry.environmentId}:${entry.step.id}`;

/** A server reached through several connections is one environment, so its steps show once. */
function detectedEntries(
  sources: ReadonlyArray<DetectedManualStepsSource>,
): ReadonlyArray<DetectedManualStepEntry> {
  const entries = new Map<string, DetectedManualStepEntry>();
  for (const source of sources) {
    if (source.status !== "listed") continue;
    for (const step of source.steps) {
      const entry = { environmentId: source.environmentId, step };
      const key = detectedManualStepKey(entry);
      if (!entries.has(key)) entries.set(key, entry);
    }
  }
  return [...entries.values()];
}

/**
 * Every client picks the same reviewer by comparing ids, not by catalog order, so a user's
 * clients review a step on one machine while the same machines are connected to them.
 */
function lowestReviewEnvironmentId(sources: ReadonlyArray<ManualStepsSource>) {
  let lowest: EnvironmentId | null = null;
  for (const source of sources) {
    if (source.status !== "listed" || source.reviewEnvironmentId === undefined) continue;
    if (lowest === null || source.reviewEnvironmentId < lowest) lowest = source.reviewEnvironmentId;
  }
  return lowest;
}

/** Machines share pending lists, but a scheduled check can use only its own machine's token. */
export function combineManualSteps(
  sources: ReadonlyArray<ManualStepsSource>,
  detectedSources: ReadonlyArray<DetectedManualStepsSource> = [],
  chatHosts: ReadonlyArray<ManualStepChatHost> = [],
): ManualStepsView {
  const listed = sources.filter((source) => source.status === "listed");
  const detected = detectedEntries(detectedSources);
  const readFailures = sources.filter((source) => source.status === "failed");
  if (listed.length > 0 || detected.length > 0 || readFailures.length > 0) {
    const oldestReadAt = listed.reduce<string | null>(
      (oldest, source) =>
        oldest === null || source.checkedAt < oldest ? source.checkedAt : oldest,
      null,
    );
    const steps = listed.flatMap((source) => source.steps);
    // Keep an offline snapshot visible when no other server can supply a fresh copy.
    const { classes, unclassed } = classifyManualSteps(
      latestByThread(
        listed.length ? steps : readFailures.flatMap((source) => source.cachedSteps ?? []),
      ),
    );
    const groups = groupManualSteps(unclassed, detected);
    return {
      status: "listed",
      groups,
      classes,
      count: groups.reduce(
        (total, group) => total + group.steps.length + group.detected.length,
        classes.length + readFailures.length,
      ),
      readFailures,
      coverage: {
        read: listed.length,
        total: sources.filter((source) => source.status !== "not-connected").length,
        oldestReadAt,
      },
      reviewEnvironmentId: lowestReviewEnvironmentId(sources),
      chatHosts: [...chatHosts].sort((left, right) =>
        left.environmentId.localeCompare(right.environmentId),
      ),
    };
  }
  if (
    sources.some((source) => source.status === "loading") ||
    detectedSources.some((source) => source.status === "loading")
  ) {
    return { status: "loading" };
  }
  return { status: "not-connected" };
}

const isManualStepsListError = Schema.is(ManualStepsListError);
const isManualStepReviewError = Schema.is(ManualStepReviewError);

function manualStepsSource(
  result: AsyncResult.AsyncResult<ManualStepsListResult, unknown>,
  reader: ManualStepChatHost,
  reviews: boolean,
): ManualStepsSource {
  const value = Option.getOrUndefined(AsyncResult.value(result));
  // AsyncResult.value also returns a previous success after a failed refresh.
  if (result._tag === "Failure") {
    const error = Cause.findErrorOption(result.cause);
    const reason =
      Option.isSome(error) && isManualStepsListError(error.value) ? error.value.reason : "offline";
    return {
      status: "failed",
      environmentId: reader.environmentId,
      machine: reader.machine,
      reason,
      ...(reason === "offline" && value?._tag === "Listed" ? { cachedSteps: value.steps } : {}),
    };
  }
  if (value === undefined) return { status: "loading" };
  if (value._tag === "NotConnected") return { status: "not-connected" };
  return {
    status: "listed",
    checkedAt: value.checkedAt,
    steps: value.steps,
    ...(reviews ? { reviewEnvironmentId: reader.environmentId } : {}),
  };
}

function detectedManualStepsSource(
  environmentId: EnvironmentId,
  result: AsyncResult.AsyncResult<DetectedManualStepsResult, unknown>,
): DetectedManualStepsSource {
  const value = AsyncResult.value(result);
  if (Option.isSome(value)) {
    return { status: "listed", environmentId, steps: value.value.steps };
  }
  return result._tag === "Failure" ? { status: "failed" } : { status: "loading" };
}

/** One step's review as a client shows it. */
export type ManualStepReviewState =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly reason: ManualStepReviewProblem }
  /** `refreshing` while a new review replaces this one. */
  | {
      readonly status: "ready";
      readonly review: ManualStepReview;
      readonly refreshing: boolean;
    };

/** Asks for the review in this client's interface language. */
export const manualStepReviewInput = (
  step: Pick<ManualStep, "threadId" | "updatedAt">,
): ManualStepReviewInput => ({
  threadId: step.threadId,
  updatedAt: step.updatedAt,
  language: getActiveLanguage(),
});

/** The step's title and text in the reader's language once its review has them, else as written. */
export function manualStepShownText(
  step: Pick<ManualStep, "title" | "step">,
  review: ManualStepReviewState | null,
): { readonly title: string; readonly step: string } {
  return review?.status === "ready" && review.review.translation !== undefined
    ? review.review.translation
    : { title: step.title, step: step.step };
}

export function manualStepReviewState(
  result: AsyncResult.AsyncResult<ManualStepReview, unknown>,
): ManualStepReviewState {
  const value = AsyncResult.value(result);
  if (Option.isSome(value)) {
    return { status: "ready", review: value.value, refreshing: result.waiting };
  }
  if (result._tag !== "Failure") return { status: "loading" };
  const error = Cause.findErrorOption(result.cause);
  return {
    status: "failed",
    reason:
      Option.isSome(error) && isManualStepReviewError(error.value) ? error.value.reason : "offline",
  };
}

interface ManualStepsKey {
  /** Environments that serve `manualSteps.list`. */
  readonly list: ReadonlyArray<ManualStepChatHost>;
  /** Environments that serve `manualSteps.detected`; older servers do not. */
  readonly detected: ReadonlyArray<EnvironmentId>;
  /** Connected environments that serve `manualSteps.review`; older servers do not. */
  readonly reviews: ReadonlyArray<EnvironmentId>;
  /** Connected environments that serve `manualSteps.startChat`, with their labels. */
  readonly chats: ReadonlyArray<ManualStepChatHost>;
}

/**
 * The key of `view` for the servers that serve either list, or null when none does. A server
 * that is not connected keeps its last list, but only connected ones review and start chats.
 */
export function manualStepsEnvironmentIdsKey(
  serverConfigs: ReadonlyMap<
    EnvironmentId,
    Pick<ServerConfig, "environment" | "scratchWorkspaceRoot">
  >,
  connectedEnvironmentIds: ReadonlyArray<EnvironmentId>,
): string | null {
  const serving = (
    capability: "manualSteps" | "detectedManualSteps" | "manualStepReviews" | "manualStepChats",
  ) =>
    [...serverConfigs]
      .filter(([, config]) => config.environment.capabilities[capability] === true)
      .map(([environmentId]) => environmentId);
  const connected = (environmentId: EnvironmentId) =>
    connectedEnvironmentIds.includes(environmentId);
  const key: ManualStepsKey = {
    list: serving("manualSteps").map((environmentId) => ({
      environmentId,
      machine: serverConfigs.get(environmentId)!.environment.label,
    })),
    detected: serving("detectedManualSteps"),
    reviews: serving("manualStepReviews").filter(connected),
    // The chat is a thread without a project, which a server whose data sits inside a checkout
    // cannot host.
    chats: serving("manualStepChats")
      .filter(connected)
      .flatMap((environmentId) => {
        const config = serverConfigs.get(environmentId);
        return config?.scratchWorkspaceRoot === undefined
          ? []
          : [{ environmentId, machine: config.environment.label }];
      }),
  };
  return key.list.length === 0 && key.detected.length === 0 ? null : JSON.stringify(key);
}

export function createManualStepsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:manual-steps:list",
    tag: WS_METHODS.manualStepsList,
    // Each read asks ThreadPage for every machine folder, so an open panel shares one briefly.
    staleTimeMs: 60_000,
    refreshIntervalMs: LIST_REFRESH_MS,
  });
  const detected = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:manual-steps:detected",
    tag: WS_METHODS.manualStepsDetected,
    // Served from provider status the server already holds, so a sign-in clears within a minute.
    staleTimeMs: 30_000,
    refreshIntervalMs: 60_000,
  });
  const reviewQuery = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:manual-steps:review",
    tag: WS_METHODS.manualStepsReview,
    staleTimeMs: 24 * 60 * 60_000,
  });
  const writable = createWritableQueryAtomFamily<ManualStepReview, unknown>();
  /** A review of one step version never changes, so it is read once and kept. */
  const review = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: ManualStepReviewInput;
  }) => writable(reviewQuery(target));
  const reviewAgain = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:manual-steps:review-again",
    tag: WS_METHODS.manualStepsReviewAgain,
    // The card looks at the review of the input it showed, which the server may store under a
    // later updatedAt; a failed card must show the new review too.
    onSuccess: (target, registry, result) =>
      Effect.sync(() => {
        const atom = review(target);
        if (registry.get(atom).waiting) registry.refresh(atom);
        registry.set(atom, AsyncResult.success(result));
      }),
  });
  // One atom for every step, holding only the steps the user chose something for, and kept
  // through remounts so a retry from a reopened card still replays.
  const starts = Atom.make<ReadonlyMap<string, ManualStepStart>>(new Map()).pipe(
    Atom.keepAlive,
    Atom.withLabel("environment-data:manual-steps:starts"),
  );
  const start = Atom.family((stepThreadId: string) =>
    Atom.readable((get) => get(starts).get(stepThreadId) ?? NO_START).pipe(
      Atom.withLabel(`environment-data:manual-steps:start:${stepThreadId}`),
    ),
  );
  const updateStart = (
    registry: AtomRegistry.AtomRegistry,
    stepThreadId: string,
    update: (state: ManualStepStart) => ManualStepStart,
  ) => {
    const all = registry.get(starts);
    const current = all.get(stepThreadId) ?? NO_START;
    const next = update(current);
    if (next !== current) registry.set(starts, new Map(all).set(stepThreadId, next));
  };
  /** Records the choice and returns the id to send it under; null while a start is on its way. */
  const beginStart = (
    registry: AtomRegistry.AtomRegistry,
    target: {
      readonly stepThreadId: string;
      readonly environmentId: EnvironmentId;
      readonly decision: ManualStepDecision;
    },
    options: { readonly attemptStarted: boolean; readonly newId: () => string },
  ): CommandId | null => {
    const next = beginManualStepStart(
      registry.get(starts).get(target.stepThreadId) ?? NO_START,
      target,
      options,
    );
    if (next === null) return null;
    updateStart(registry, target.stepThreadId, () => next);
    return next.attempt?.commandId ?? null;
  };
  const startChat = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:manual-steps:start-chat",
    tag: WS_METHODS.manualStepsStartChat,
    concurrency: { mode: "singleFlight", key: ({ input }) => input.commandId },
    onSuccess: (target, registry, result) =>
      Effect.sync(() =>
        updateStart(registry, target.input.step.threadId, (state) =>
          settleManualStepStart(state, target.input.commandId, result.threadId),
        ),
      ),
  });
  /**
   * Ends a start that failed, keeping its attempt for a retry. The caller does this when the
   * command settles, because a command can fail before its request is ever built.
   */
  const failStart = (
    registry: AtomRegistry.AtomRegistry,
    stepThreadId: string,
    commandId: CommandId,
  ) =>
    updateStart(registry, stepThreadId, (state) => settleManualStepStart(state, commandId, null));
  /** Keyed by a JSON {@link ManualStepsKey}. */
  const view = Atom.family((environmentIdsKey: string) => {
    const key = JSON.parse(environmentIdsKey) as ManualStepsKey;
    const chatEntries = key.chats.map((host) => ({
      host,
      permission: startChat.permissionAtom(host.environmentId),
    }));
    const listEntries = key.list.map(({ environmentId, machine }) => ({
      environmentId,
      machine,
      servesReviews: key.reviews.includes(environmentId),
      list: list({ environmentId, input: {} }),
      permission: reviewAgain.permissionAtom(environmentId),
    }));
    const detectedAtoms = key.detected.map((environmentId) =>
      detected({ environmentId, input: {} }),
    );
    return Atom.readable(
      (get): ManualStepsState => {
        const results = listEntries.map((entry) => get(entry.list));
        const detectedResults = detectedAtoms.map((atom) => get(atom));
        return {
          repairs: detectedResults.flatMap((result, index) =>
            result._tag === "Success"
              ? (result.value.repairs ?? []).map((row) => ({
                  ...row,
                  environmentId: key.detected[index]!,
                }))
              : [],
          ),
          memoryStarvations: detectedResults.flatMap((result, index) =>
            result._tag === "Success" && result.value.memoryStarvation !== undefined
              ? [{ ...result.value.memoryStarvation, environmentId: key.detected[index]! }]
              : [],
          ),
          view: combineManualSteps(
            results.map((result, index) => {
              const entry = listEntries[index]!;
              // A reviewer serves reviews and lets this client run `reviewAgain`, the same scope.
              const reviews = entry.servesReviews && get(entry.permission);
              return manualStepsSource(result, entry, reviews);
            }),
            detectedResults.map((result, index) =>
              detectedManualStepsSource(key.detected[index]!, result),
            ),
            chatEntries.flatMap((entry) => (get(entry.permission) ? [entry.host] : [])),
          ),
          refreshing: [...results, ...detectedResults].some((result) => result.waiting),
        };
      },
      (refresh) => {
        for (const entry of listEntries) refresh(entry.list);
        for (const atom of detectedAtoms) refresh(atom);
      },
    ).pipe(Atom.withLabel(`environment-data:manual-steps:view:${environmentIdsKey}`));
  });
  return {
    list,
    detected,
    view,
    review,
    reviewAgain,
    startChat,
    start,
    beginStart,
    failStart,
  };
}

export interface DetectedManualStepText {
  /** What to do, for the row's first line. */
  readonly step: string;
  /** Why, for the row's second line. */
  readonly detail: string;
}

/** The account as the rows name it: the driver, plus the account's own name when it adds one. */
export function detectedManualStepAccountLabel(
  step: Pick<DetectedManualStep, "accountName">,
  driverLabel: string,
): string {
  const name = step.accountName?.trim();
  return name && name.toLowerCase() !== driverLabel.toLowerCase()
    ? `${driverLabel} · ${name}`
    : driverLabel;
}

/** The words for a detected step; the caller names the driver and formats dates in its locale. */
export function detectedManualStepText(
  step: DetectedManualStep,
  helpers: { readonly driverLabel: string; readonly formatDate: (iso: string) => string },
): DetectedManualStepText {
  const account = detectedManualStepAccountLabel(step, helpers.driverLabel);
  switch (step.kind) {
    case "signed-out":
      return { step: t("Sign in to {account}", { account }), detail: t("Signed out") };
    case "login-expiring":
      return {
        step: t("Sign in to {account} again", { account }),
        detail: step.expiresAt
          ? t("Login ends {date}", { date: helpers.formatDate(step.expiresAt) })
          : t("Login ends soon"),
      };
    case "login-expired":
      return { step: t("Sign in to {account} again", { account }), detail: t("Login expired") };
    case "connected-app-cap":
      return {
        step: t("Sign {account} in with Codex's own login", { account }),
        detail: t("ChatGPT's app limit stopped it"),
      };
    case "mcp-needs-auth":
      return {
        step: t("Sign in to {server} for {account}", {
          server: step.serverDisplayName?.trim() || step.serverName || "MCP",
          account,
        }),
        detail: t("MCP server needs sign-in"),
      };
  }
}
