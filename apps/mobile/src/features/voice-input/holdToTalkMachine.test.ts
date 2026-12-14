import { describe, expect, it } from "vite-plus/test";
import {
  HOLD_TO_TALK_CANCEL_TRANSLATION_X,
  HOLD_TO_TALK_LOCK_TRANSLATION_Y,
  HOLD_TO_TALK_THRESHOLD_MS,
  INITIAL_HOLD_TO_TALK_STATE,
  shouldAutoSendVoiceTranscript,
  transitionHoldToTalk,
} from "./holdToTalkMachine";

describe("holdToTalkMachine", () => {
  it("keeps classic tap-to-dictate when released before the hold threshold", () => {
    const pressed = transitionHoldToTalk(INITIAL_HOLD_TO_TALK_STATE, {
      type: "press-start",
      atMs: 1_000,
    });
    expect(pressed.state.mode).toBe("pressed");

    const released = transitionHoldToTalk(pressed.state, {
      type: "release",
      atMs: 1_000 + HOLD_TO_TALK_THRESHOLD_MS - 1,
    });
    expect(released.state).toEqual(INITIAL_HOLD_TO_TALK_STATE);
    expect(released.effect).toBe("keep-tap-dictation");
  });

  it("finishes and commits hold-to-talk when released after the hold threshold", () => {
    const pressed = transitionHoldToTalk(INITIAL_HOLD_TO_TALK_STATE, {
      type: "press-start",
      atMs: 1_000,
    });
    const holding = transitionHoldToTalk(pressed.state, {
      type: "hold-timer",
      atMs: 1_000 + HOLD_TO_TALK_THRESHOLD_MS,
    });
    expect(holding.state.mode).toBe("holding");

    const released = transitionHoldToTalk(holding.state, {
      type: "release",
      atMs: 2_500,
    });
    expect(released.state).toEqual(INITIAL_HOLD_TO_TALK_STATE);
    expect(released.effect).toBe("finish-hold");
  });

  it("locks hands-free recording on upward slide and stays locked on release", () => {
    const pressed = transitionHoldToTalk(INITIAL_HOLD_TO_TALK_STATE, {
      type: "press-start",
      atMs: 1_000,
    });
    const locked = transitionHoldToTalk(pressed.state, {
      type: "move",
      translationX: -8,
      translationY: HOLD_TO_TALK_LOCK_TRANSLATION_Y,
      atMs: 1_300,
    });
    expect(locked.state.mode).toBe("locked");
    expect(locked.effect).toBe("lock");

    const released = transitionHoldToTalk(locked.state, {
      type: "release",
      atMs: 1_400,
    });
    expect(released.state.mode).toBe("locked");
    expect(released.effect).toBe("none");

    const ended = transitionHoldToTalk(released.state, { type: "session-ended" });
    expect(ended.state).toEqual(INITIAL_HOLD_TO_TALK_STATE);
  });

  it("cancels on left slide and ignores subsequent release", () => {
    const pressed = transitionHoldToTalk(INITIAL_HOLD_TO_TALK_STATE, {
      type: "press-start",
      atMs: 1_000,
    });
    const holding = transitionHoldToTalk(pressed.state, {
      type: "hold-timer",
      atMs: 1_400,
    });
    const cancelled = transitionHoldToTalk(holding.state, {
      type: "move",
      translationX: HOLD_TO_TALK_CANCEL_TRANSLATION_X,
      translationY: 0,
      atMs: 1_500,
    });
    expect(cancelled.state.mode).toBe("cancelled");
    expect(cancelled.effect).toBe("cancel");

    const released = transitionHoldToTalk(cancelled.state, {
      type: "release",
      atMs: 1_600,
    });
    expect(released.state).toEqual(INITIAL_HOLD_TO_TALK_STATE);
    expect(released.effect).toBe("none");
  });

  it("does not cancel on interrupt during pressed (permission prompt), but cancels during holding", () => {
    const pressed = transitionHoldToTalk(INITIAL_HOLD_TO_TALK_STATE, {
      type: "press-start",
      atMs: 1_000,
    });
    const interruptedEarly = transitionHoldToTalk(pressed.state, { type: "interrupt" });
    expect(interruptedEarly.state).toEqual(INITIAL_HOLD_TO_TALK_STATE);
    expect(interruptedEarly.effect).toBe("none");

    const holding = transitionHoldToTalk(pressed.state, {
      type: "hold-timer",
      atMs: 1_400,
    });
    const interruptedHolding = transitionHoldToTalk(holding.state, { type: "interrupt" });
    expect(interruptedHolding.state).toEqual(INITIAL_HOLD_TO_TALK_STATE);
    expect(interruptedHolding.effect).toBe("cancel");
  });
});

describe("shouldAutoSendVoiceTranscript", () => {
  const base = {
    initialDraftText: "",
    hasAttachments: false,
    hasQueuedEdit: false,
    isApprovalRedirect: false,
    hasActiveTurn: false,
  };

  it("allows auto-send only for an empty idle draft", () => {
    expect(shouldAutoSendVoiceTranscript(base)).toBe(true);
    expect(shouldAutoSendVoiceTranscript({ ...base, initialDraftText: "   " })).toBe(true);
    expect(shouldAutoSendVoiceTranscript({ ...base, initialDraftText: "existing" })).toBe(false);
    expect(shouldAutoSendVoiceTranscript({ ...base, hasAttachments: true })).toBe(false);
    expect(shouldAutoSendVoiceTranscript({ ...base, hasQueuedEdit: true })).toBe(false);
    expect(shouldAutoSendVoiceTranscript({ ...base, isApprovalRedirect: true })).toBe(false);
    expect(shouldAutoSendVoiceTranscript({ ...base, hasActiveTurn: true })).toBe(false);
  });
});
