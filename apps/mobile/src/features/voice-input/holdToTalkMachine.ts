export const HOLD_TO_TALK_THRESHOLD_MS = 220;
export const HOLD_TO_TALK_CANCEL_TRANSLATION_X = -72;
export const HOLD_TO_TALK_LOCK_TRANSLATION_Y = -52;

export type HoldToTalkMode = "idle" | "pressed" | "holding" | "locked" | "cancelled";

export interface HoldToTalkState {
  readonly mode: HoldToTalkMode;
  readonly startedAtMs: number | null;
}

export const INITIAL_HOLD_TO_TALK_STATE: HoldToTalkState = {
  mode: "idle",
  startedAtMs: null,
};

export type HoldToTalkEffect = "none" | "cancel" | "lock" | "finish-hold" | "keep-tap-dictation";

export type HoldToTalkEvent =
  | { readonly type: "press-start"; readonly atMs: number }
  | { readonly type: "hold-timer"; readonly atMs: number }
  | {
      readonly type: "move";
      readonly translationX: number;
      readonly translationY: number;
      readonly atMs: number;
    }
  | { readonly type: "release"; readonly atMs: number }
  | { readonly type: "interrupt" }
  | { readonly type: "session-ended" };

export interface HoldToTalkTransition {
  readonly state: HoldToTalkState;
  readonly effect: HoldToTalkEffect;
}

function heldLongEnough(startedAtMs: number | null, atMs: number): boolean {
  return startedAtMs !== null && atMs - startedAtMs >= HOLD_TO_TALK_THRESHOLD_MS;
}

export function transitionHoldToTalk(
  state: HoldToTalkState,
  event: HoldToTalkEvent,
): HoldToTalkTransition {
  switch (event.type) {
    case "press-start":
      if (state.mode !== "idle") return { state, effect: "none" };
      return {
        state: { mode: "pressed", startedAtMs: event.atMs },
        effect: "none",
      };

    case "hold-timer":
      if (state.mode !== "pressed" || !heldLongEnough(state.startedAtMs, event.atMs)) {
        return { state, effect: "none" };
      }
      return {
        state: { mode: "holding", startedAtMs: state.startedAtMs },
        effect: "none",
      };

    case "move": {
      if (state.mode !== "pressed" && state.mode !== "holding") {
        return { state, effect: "none" };
      }
      if (event.translationX <= HOLD_TO_TALK_CANCEL_TRANSLATION_X) {
        return {
          state: { mode: "cancelled", startedAtMs: state.startedAtMs },
          effect: "cancel",
        };
      }
      if (event.translationY <= HOLD_TO_TALK_LOCK_TRANSLATION_Y) {
        return {
          state: { mode: "locked", startedAtMs: state.startedAtMs },
          effect: "lock",
        };
      }
      if (state.mode === "pressed" && heldLongEnough(state.startedAtMs, event.atMs)) {
        return {
          state: { mode: "holding", startedAtMs: state.startedAtMs },
          effect: "none",
        };
      }
      return { state, effect: "none" };
    }

    case "release":
      if (state.mode === "pressed") {
        const effect: HoldToTalkEffect = heldLongEnough(state.startedAtMs, event.atMs)
          ? "finish-hold"
          : "keep-tap-dictation";
        return { state: INITIAL_HOLD_TO_TALK_STATE, effect };
      }
      if (state.mode === "holding") {
        return { state: INITIAL_HOLD_TO_TALK_STATE, effect: "finish-hold" };
      }
      if (state.mode === "locked") {
        return { state, effect: "none" };
      }
      return { state: INITIAL_HOLD_TO_TALK_STATE, effect: "none" };

    case "interrupt":
      if (state.mode === "holding") {
        return { state: INITIAL_HOLD_TO_TALK_STATE, effect: "cancel" };
      }
      if (state.mode === "locked") {
        return { state, effect: "none" };
      }
      return { state: INITIAL_HOLD_TO_TALK_STATE, effect: "none" };

    case "session-ended":
      return { state: INITIAL_HOLD_TO_TALK_STATE, effect: "none" };
  }
}

export function shouldAutoSendVoiceTranscript(input: {
  readonly initialDraftText: string;
  readonly hasAttachments: boolean;
  readonly hasQueuedEdit: boolean;
  readonly isApprovalRedirect: boolean;
  readonly hasActiveTurn: boolean;
}): boolean {
  return (
    input.initialDraftText.trim().length === 0 &&
    !input.hasAttachments &&
    !input.hasQueuedEdit &&
    !input.isApprovalRedirect &&
    !input.hasActiveTurn
  );
}
