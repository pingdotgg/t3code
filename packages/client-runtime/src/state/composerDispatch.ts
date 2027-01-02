import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import {
  isClearComposerCommand,
  isForkComposerCommand,
  parseCaptainCommand,
  parseSideChatCommand,
} from "@t3tools/shared/composerTrigger";
import { draftModelPickMatchesThread } from "@t3tools/shared/model";
import { queuedRunPick } from "@t3tools/shared/queuedMessageSelection";
import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";
import { msg } from "gt-i18n";

import { parseCodexFeedbackCommand } from "./threadFeedback.ts";

export const FORK_UNAVAILABLE = msg("Cannot fork from the last response.");

/** History can load after navigation or another edit. Only consume the original command. */
export type ForkLatest = (consumeCommand: () => boolean) => Promise<void>;

export type ComposerDispatchMode = "auto" | "queue" | "steer" | "restart";
export type ActiveTurnComposerAction = Exclude<ComposerDispatchMode, "auto">;

/**
 * The model a follow-up names, or undefined to run on the thread's selection when it starts.
 * A pick that matches the thread stays explicit while a message ahead is pinned to another model,
 * because that message moves the thread first.
 */
export function composerModelSelectionOverride(
  pick: ModelSelection | undefined,
  threadSelection: ModelSelection,
  ahead?: Pick<OrchestrationV2ThreadProjection, "runs" | "messages"> & {
    /** Earlier messages the server does not have yet. */
    readonly undelivered?: ReadonlyArray<{ readonly modelSelection?: ModelSelection }>;
  },
): ModelSelection | undefined {
  if (pick === undefined || !draftModelPickMatchesThread(pick, threadSelection)) return pick;
  if (ahead === undefined) return undefined;
  const movesThread = (selection: ModelSelection | undefined) =>
    selection !== undefined && !draftModelPickMatchesThread(selection, threadSelection);
  const pinnedElsewhere =
    ahead.undelivered?.some((message) => movesThread(message.modelSelection)) === true ||
    ahead.runs.some(
      (run) =>
        run.status === "queued" &&
        // The message is looked up only for a run that could move the thread.
        (movesThread(run.modelSelection) || run.pickedModelSelection !== undefined) &&
        movesThread(
          queuedRunPick(
            run,
            ahead.messages.find((message) => message.id === run.userMessageId),
          ),
        ),
    );
  return pinnedElsewhere ? pick : undefined;
}

/**
 * Where a model picked for an existing thread is saved at once. Another instance would replace the
 * live session, which may hold an open question, so that pick stays in the composer for the next
 * message and only queued messages that follow the thread take it. Null saves it nowhere yet.
 */
export function modelPickTarget(
  pick: ModelSelection,
  threadSelection: ModelSelection,
  capabilities: Pick<ExecutionEnvironmentCapabilities, "queueModelSelection"> | undefined,
): "thread" | "queue" | null {
  if (pick.instanceId === threadSelection.instanceId) return "thread";
  return capabilities?.queueModelSelection === true ? "queue" : null;
}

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
