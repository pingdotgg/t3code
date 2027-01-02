import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isClearComposerCommand,
  isForkComposerCommand,
  parseCaptainCommand,
  parseSideChatCommand,
} from "@t3tools/shared/composerTrigger";
import { draftModelPickMatchesThread } from "@t3tools/shared/model";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";
import { msg } from "gt-i18n";

import { parseCodexFeedbackCommand } from "./threadFeedback.ts";

export const FORK_UNAVAILABLE = msg("Cannot fork from the last response.");

/** History can load after navigation or another edit. Only consume the original command. */
export type ForkLatest = (consumeCommand: () => boolean) => Promise<void>;

export type ComposerDispatchMode = "auto" | "queue" | "steer" | "restart";
export type ActiveTurnComposerAction = Exclude<ComposerDispatchMode, "auto">;

const BUSY_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** Whether a message sent now joins a run. A thread that is not loaded goes by its list entry. */
export function composerThreadRunning(
  runs: ReadonlyArray<{ readonly status: string }> | undefined,
  shell: { readonly latestRun: { readonly status: string } | null } | null,
): boolean {
  if (runs !== undefined) return runs.some((run) => BUSY_RUN_STATUSES.has(run.status));
  return shell?.latestRun != null && BUSY_RUN_STATUSES.has(shell.latestRun.status);
}

/**
 * The model a queued follow-up names. Undefined when it is the thread's own, so the message runs
 * on whatever the thread is on when it starts instead of a copy from now. A message waiting ahead
 * that names another model moves the thread first, so behind it the pick is named.
 */
export function queuedFollowUpModelSelection<Waiting>(input: {
  readonly pick: ModelSelection;
  readonly threadSelection: ModelSelection;
  readonly waitingAhead: ReadonlyArray<Waiting>;
  readonly modelOf: (waiting: Waiting) => ModelSelection;
  /** Asked only about a message on another model than the thread's. */
  readonly followsThread: (waiting: Waiting) => boolean;
  /** Messages this device has not handed to the server yet; one without a model follows the thread. */
  readonly unsentAhead?: ReadonlyArray<{ readonly modelSelection?: ModelSelection | undefined }>;
}): ModelSelection | undefined {
  const { pick, threadSelection } = input;
  // Web names `fastMode: false` where the thread and mobile leave it unset; that is the same model.
  const movesThread = (model: ModelSelection) =>
    !draftModelPickMatchesThread(model, threadSelection);
  if (movesThread(pick)) return pick;
  return input.waitingAhead.some(
    (waiting) => movesThread(input.modelOf(waiting)) && !input.followsThread(waiting),
  ) ||
    input.unsentAhead?.some(
      ({ modelSelection }) => modelSelection !== undefined && movesThread(modelSelection),
    ) === true
    ? pick
    : undefined;
}

/** `queuedFollowUpModelSelection` accessors for the queue the thread's workflow lists. */
export const queuedRunModel = (queued: {
  readonly run: { readonly modelSelection: ModelSelection };
}): ModelSelection => queued.run.modelSelection;
export const queuedRunFollowsThread = (queued: {
  readonly message?: { readonly followsThreadSelection?: true | undefined } | undefined;
}): boolean => queued.message?.followsThreadSelection === true;

export function resolveComposerDispatchMode(input: {
  readonly running: boolean;
  readonly alternateModifier: boolean;
  readonly activeTurnDefault?: ActiveTurnComposerAction;
  /** False while the active turn cannot take steering input, such as an explicit /compact. */
  readonly canSteer?: boolean;
}): ComposerDispatchMode {
  if (!input.running) return "auto";
  if (input.canSteer === false) return "queue";
  const defaultAction = input.activeTurnDefault ?? "steer";
  if (input.alternateModifier) return defaultAction === "queue" ? "steer" : "queue";
  return defaultAction;
}

// Automatic compaction takes steers only where the provider says a steer leaves it running.
export function compactionBlocksSteering(input: {
  readonly compactCommandIsActive: boolean;
  readonly compactionRunning: boolean;
  readonly steersDuringCompaction: boolean;
  readonly run: { readonly userMessageId: string } | undefined;
  readonly messages:
    | ReadonlyArray<{
        readonly id: string;
        readonly text: string;
        readonly attachments?: ReadonlyArray<unknown>;
      }>
    | undefined;
}): boolean {
  if (input.compactCommandIsActive) return true;
  if (!input.compactionRunning) return false;
  if (!input.steersDuringCompaction) return true;
  if (input.run === undefined) return false;
  const message = input.messages?.find((message) => message.id === input.run?.userMessageId);
  return (
    (message?.attachments?.length ?? 0) === 0 &&
    /^\/compact(?:\s|$)/i.test(message?.text.trim() ?? "")
  );
}

export function alternateComposerDispatchAction(
  activeTurnDefault?: ActiveTurnComposerAction,
): ActiveTurnComposerAction {
  return resolveComposerDispatchMode({
    running: true,
    alternateModifier: true,
    ...(activeTurnDefault === undefined ? {} : { activeTurnDefault }),
  }) as ActiveTurnComposerAction;
}

const SEND_REPEAT_STOP_GUARD_MS = 500;
// Wider than the jitter of a double click or double tap, narrower than the button Stop appears in.
const SEND_REPEAT_STOP_GUARD_DISTANCE = 10;

export interface ComposerPress {
  readonly at: number;
  readonly x: number;
  readonly y: number;
  /** The input that pressed, such as mouse, pen or touch. */
  readonly source: string | null;
}

/**
 * Stop takes Send's place once the draft is sent. A press on it repeats the send when the same
 * input lands in the same spot this soon after; any other press was aimed at Stop.
 */
export function stopPressRepeatsSend(send: ComposerPress, stop: ComposerPress): boolean {
  return (
    stop.at - send.at < SEND_REPEAT_STOP_GUARD_MS &&
    stop.source === send.source &&
    Math.hypot(stop.x - send.x, stop.y - send.y) <= SEND_REPEAT_STOP_GUARD_DISTANCE
  );
}

/** The composer runs these drafts itself, so they never queue for or steer a running turn. */
export function composerRunsDraftLocally(input: {
  readonly text: string;
  /** The text a send reads commands from, when it strips more than `text`. */
  readonly commandText?: string;
  readonly holdsOnlyText: boolean;
  readonly sideChat: boolean;
  readonly usageLimits: boolean;
  readonly codexFeedback: boolean;
  readonly freshSession: boolean;
  readonly fork: boolean;
  readonly captain: boolean;
}): boolean {
  if (input.sideChat && parseSideChatCommand(input.text) !== null) return true;
  if (!input.holdsOnlyText) return false;
  const commandText = input.commandText ?? input.text;
  return (
    (input.usageLimits && isUsageLimitsCommand(input.text)) ||
    (input.codexFeedback && parseCodexFeedbackCommand(commandText) !== null) ||
    (input.fork && isForkComposerCommand(commandText)) ||
    (input.captain && parseCaptainCommand(commandText)?.prompt === "") ||
    (input.freshSession && isClearComposerCommand(commandText))
  );
}
