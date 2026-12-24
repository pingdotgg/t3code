import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { useLayoutEffect } from "react";

// Mirrored in T3KeyboardCommandsModule (Swift and Kotlin), which reads it off the focused view.
const NATIVE_ID_PREFIX = "submitAnswersOnEnter:";

const submits = new Map<string, () => void>();

/** Marks an option on which a hardware keyboard's Enter submits the answers, while Space toggles. */
export function answerSubmitNativeId(requestId: RuntimeRequestId): string {
  return `${NATIVE_ID_PREFIX}${requestId}`;
}

/** Runs `submit` for Enter on an option marked with this request's `answerSubmitNativeId`. */
export function useAnswerSubmitOnEnter(requestId: RuntimeRequestId, submit: () => void): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the handler that native key capture reaches through dispatchAnswerSubmit
  useLayoutEffect(() => {
    const nativeId = answerSubmitNativeId(requestId);
    submits.set(nativeId, submit);
    return () => {
      if (submits.get(nativeId) === submit) submits.delete(nativeId);
    };
  }, [requestId, submit]);
}

export function dispatchAnswerSubmit(nativeId: string): void {
  submits.get(nativeId)?.();
}
