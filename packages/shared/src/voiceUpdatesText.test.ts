import { expect, it } from "vite-plus/test";

import { parseSpeakFailure, type SpeakFailure, speakFailureText } from "./voiceUpdatesText.ts";

// Clients show their own copy by parsing what the server wrote; a wording change must keep both in step.
it("reads every failure back from the text the agent was given", () => {
  const device = "Pixel 9, work (Android app)";
  const failures: Array<SpeakFailure> = [
    { kind: "voice_off" },
    { kind: "no_answer" },
    { kind: "child_thread" },
    { kind: "no_device" },
    { kind: "device_disconnected", device },
    { kind: "no_response", device },
    { kind: "cannot_play", reason: "app_in_background", device },
    { kind: "cannot_play", reason: "voice_off_on_device", device },
    { kind: "cannot_play", reason: "autoplay_blocked", device },
    { kind: "cannot_play", reason: "playback_failed", device },
  ];
  for (const failure of failures) {
    expect(parseSpeakFailure(speakFailureText(failure))).toEqual(failure);
  }
  expect(
    parseSpeakFailure("Could not read this thread. The message is shown as text in the thread."),
  ).toBeUndefined();
});
