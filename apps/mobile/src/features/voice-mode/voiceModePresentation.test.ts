import type { VoiceModeState } from "@t3tools/client-runtime/voice-mode";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  voiceModeButtonPress,
  voiceModePanelActions,
  voiceModeUnsentTranscript,
  type VoiceModePanelAction,
} from "./voiceModePresentation";

const session = {
  id: 1,
  environmentId: EnvironmentId.make("environment-a"),
  threadId: ThreadId.make("thread-1"),
};

describe("Voice Mode panel", () => {
  it.each<[VoiceModeState, ReadonlyArray<VoiceModePanelAction>]>([
    [{ phase: "off" }, []],
    [{ phase: "starting", session }, ["mute"]],
    [{ phase: "listening", session, transcript: "" }, ["send-now", "mute"]],
    [{ phase: "finalizing", session }, ["mute"]],
    [{ phase: "submitting", session }, []],
    [{ phase: "waiting", session }, []],
    [{ phase: "speaking", session, messageId: MessageId.make("reply-1") }, ["stop-reading"]],
    [{ phase: "paused", session, reason: "muted" }, ["unmute"]],
    [{ phase: "paused", session, reason: "backgrounded" }, ["resume"]],
    [{ phase: "paused", session, reason: "disconnected" }, ["resume"]],
  ])("offers only the action that fits %#, besides exiting", (state, actions) => {
    expect(voiceModePanelActions(state)).toEqual(actions);
  });

  it.each([
    ["send-uncertain", "unknown"],
    ["no-reply", "sent"],
    ["approval-pending", "not-sent"],
    ["screen-left", "not-sent"],
  ] as const)("keeps a %s transcript for review as %s", (reason, delivery) => {
    expect(
      voiceModeUnsentTranscript({ phase: "paused", session, reason, transcript: "Rerun it" }),
    ).toEqual({ delivery, text: "Rerun it" });
  });

  it("shows no transcript line without a kept transcript", () => {
    expect(voiceModeUnsentTranscript({ phase: "paused", session, reason: "muted" })).toBeNull();
    expect(voiceModeUnsentTranscript({ phase: "submitting", session })).toBeNull();
  });
});

describe("Voice Mode button", () => {
  it("starts when available, explains when not, and exits an active session", () => {
    expect(voiceModeButtonPress(false, null)).toBe("start");
    expect(voiceModeButtonPress(false, "Turn on Read aloud")).toBe("explain");
    expect(voiceModeButtonPress(true, null)).toBe("exit");
    expect(voiceModeButtonPress(true, "Turn on Read aloud")).toBe("exit");
  });
});
