import { applyListContinuationOnNewlineInsert } from "@t3tools/client-runtime/composer-editor/list-continuation";
import type { ComposerEditorSelection } from "./T3ComposerEditor.types";

export interface PendingListContinuation {
  readonly raw: string;
  readonly continued: string;
  readonly selection: ComposerEditorSelection;
  readonly rawCaret: number;
  readonly channel: "text" | "selection";
  readonly eventCount: number;
  readonly resetGeneration: number | null;
}

export interface NativeListContinuationStep {
  readonly value: string;
  readonly selection: ComposerEditorSelection;
  readonly nextPending: PendingListContinuation | null;
  readonly rewritten: boolean;
}

/**
 * Resolves list continuation for a native `T3ComposerEditor` text or selection event without
 * swallowing Undo, yanking user taps, or clobbering dictation rebases.
 */
export function resolveNativeListContinuationStep(
  pending: PendingListContinuation | null,
  prevNativeValue: string,
  incomingValue: string,
  incomingSelection: ComposerEditorSelection,
  incomingEventCount: number,
  incomingResetGeneration: number | null,
  selectionOnly: boolean,
  enabled: boolean,
  bypass: boolean,
  maxChars: number,
): NativeListContinuationStep {
  if (bypass) {
    return {
      value: incomingValue,
      selection: incomingSelection,
      nextPending: null,
      rewritten: false,
    };
  }

  if (pending !== null) {
    const sameGeneration =
      pending.resetGeneration === null || pending.resetGeneration === incomingResetGeneration;
    // Android ordering A: follow-up selection event carrying the pre-continuation raw snapshot.
    if (
      enabled &&
      sameGeneration &&
      selectionOnly &&
      incomingValue === pending.raw &&
      incomingSelection.start === pending.rawCaret &&
      incomingSelection.end === pending.rawCaret
    ) {
      return {
        value: pending.continued,
        selection: pending.selection,
        nextPending: { ...pending, eventCount: incomingEventCount },
        rewritten: true,
      };
    }
    // Android ordering B: single paired text event right after a selection event carried `\n`.
    if (
      enabled &&
      sameGeneration &&
      !selectionOnly &&
      pending.channel === "selection" &&
      incomingValue === pending.raw &&
      incomingEventCount === pending.eventCount + 1
    ) {
      return {
        value: pending.continued,
        selection: pending.selection,
        nextPending: { ...pending, channel: "text", eventCount: incomingEventCount },
        rewritten: true,
      };
    }
  }

  if (enabled) {
    const continued = applyListContinuationOnNewlineInsert(
      prevNativeValue,
      incomingValue,
      incomingSelection.start,
      incomingSelection.end,
      maxChars,
    );
    if (continued !== null) {
      return {
        value: continued.text,
        selection: continued.selection,
        nextPending: {
          raw: incomingValue,
          continued: continued.text,
          selection: continued.selection,
          rawCaret: incomingSelection.start,
          channel: selectionOnly ? "selection" : "text",
          eventCount: incomingEventCount,
          resetGeneration: incomingResetGeneration,
        },
        rewritten: true,
      };
    }
  }

  return {
    value: incomingValue,
    selection: incomingSelection,
    nextPending: null,
    rewritten: false,
  };
}

/**
 * Pure render-time predicate (no ref mutations) determining whether the current render should
 * force the controlled revision stamp, disable `isNativeEcho`, and supply the continuation caret.
 */
export function isPendingListContinuationActive(
  pending: PendingListContinuation | null,
  enabled: boolean,
  value: string,
  mostRecentEventCount: number,
  resetGeneration: number | null,
): pending is PendingListContinuation {
  return (
    pending !== null &&
    enabled &&
    value === pending.continued &&
    pending.eventCount === mostRecentEventCount &&
    (pending.resetGeneration === null || pending.resetGeneration === resetGeneration)
  );
}
