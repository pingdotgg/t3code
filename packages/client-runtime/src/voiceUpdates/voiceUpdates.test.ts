import { speakFailureText } from "@t3tools/shared/voiceUpdatesText";
import { describe, expect, it } from "vite-plus/test";

import { VoicePlaybackRefused, createVoicePlayback } from "./playback.ts";
import { createVoicePresenceThrottle } from "./presence.ts";
import { spokenOutcomeLabel } from "./spoken.ts";

describe("createVoicePlayback", () => {
  it("plays a request once and never replays one it has seen", async () => {
    const played: Array<string> = [];
    const play = createVoicePlayback({
      refusal: () => null,
      start: async (message) => void played.push(message),
    });
    expect(await play({ requestId: "r1", message: "Hello" })).toEqual({ type: "playing" });
    expect(await play({ requestId: "r1", message: "Hello" })).toBeNull();
    expect(played).toEqual(["Hello"]);
  });

  it("says why nothing played, and does not start playback", async () => {
    let started = false;
    const play = createVoicePlayback({
      refusal: () => "app_in_background",
      start: async () => void (started = true),
    });
    expect(await play({ requestId: "r1", message: "Hello" })).toEqual({
      type: "cannot_play",
      reason: "app_in_background",
    });
    expect(started).toBe(false);
  });

  it("reports a refused or failed start", async () => {
    const refused = createVoicePlayback({
      refusal: () => null,
      start: async () => {
        throw new VoicePlaybackRefused({ reason: "autoplay_blocked" });
      },
    });
    expect(await refused({ requestId: "r1", message: "Hi" })).toEqual({
      type: "cannot_play",
      reason: "autoplay_blocked",
    });
    const failed = createVoicePlayback({
      refusal: () => null,
      start: async () => {
        throw new Error("boom");
      },
    });
    expect(await failed({ requestId: "r2", message: "Hi" })).toEqual({
      type: "cannot_play",
      reason: "playback_failed",
    });
  });
});

describe("createVoicePresenceThrottle", () => {
  it("reports at most once per interval per environment", () => {
    let now = 0;
    const throttle = createVoicePresenceThrottle(() => now, 30_000);
    expect(throttle.shouldReport("env-a")).toBe(true);
    expect(throttle.shouldReport("env-a")).toBe(false);
    expect(throttle.shouldReport("env-b")).toBe(true);
    now = 29_999;
    expect(throttle.shouldReport("env-a")).toBe(false);
    now = 30_000;
    expect(throttle.shouldReport("env-a")).toBe(true);
  });

  it("reports again on a fresh connection", () => {
    const throttle = createVoicePresenceThrottle(() => 0, 30_000);
    expect(throttle.shouldReport("env-a")).toBe(true);
    throttle.forget("env-a");
    expect(throttle.shouldReport("env-a")).toBe(true);
  });
});

describe("spokenOutcomeLabel", () => {
  it("shows the person its own copy for what the server told the agent", () => {
    const label = (reason: string | undefined) =>
      spokenOutcomeLabel({ state: "not_spoken", reason });
    expect(
      label(
        speakFailureText({
          kind: "cannot_play",
          reason: "app_in_background",
          device: "iPhone (iOS app)",
        }),
      ),
    ).toBe("Not spoken: iPhone (iOS app) is in the background");
    expect(label(speakFailureText({ kind: "voice_off" }))).toBe(
      "Not spoken: voice updates are off in this chat",
    );
    expect(label("connection closed")).toBe("Not spoken");
    expect(label(undefined)).toBe("Not spoken");
  });
});
