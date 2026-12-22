import {
  VoiceInputController,
  type VoiceInputState,
  type VoiceRecorder,
} from "@t3tools/client-runtime/voice-input";
import { describe, expect, it } from "@effect/vitest";

import { createVoiceBackgroundSend, resolvePendingVoiceSend } from "./voiceInputPresentation.ts";

describe("createVoiceBackgroundSend", () => {
  it("begins before backgrounding, survives parallel mic release and claim, and ends on settlement", async () => {
    const calls: Array<readonly [number, boolean]> = [];
    const backgroundSend = createVoiceBackgroundSend((id, active) => {
      calls.push([id, active]);
    });

    const releaseMic = Promise.withResolvers<void>();
    const attach = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    const readyToSend = Promise.withResolvers<void>();
    let pending: { committed: boolean } | null = null;
    let phase: VoiceInputState["phase"] = "idle";

    const recorder: VoiceRecorder & { uri: string | null } = {
      uri: null,
      prepareToRecordAsync: async () => {
        recorder.uri = "/tmp/voice.m4a";
      },
      record: () => {},
      stop: async () => {},
    };

    const controller = new VoiceInputController({
      recorder,
      recordingDurationMillis: () => 1200,
      getRecordingHandler: () => () => attach.promise,
      getTranscriber: () => null,
      requestPermission: async () => ({ granted: true, canAskAgain: true }),
      configureRecording: async () => {},
      releaseRecording: () => releaseMic.promise,
      deleteRecording: () => {},
      readDraft: () => ({ ownerKey: "thread-1", text: "", selection: { start: 0, end: 0 } }),
      commitDraft: () => {},
      onDraftCommitted: () => {
        if (pending !== null) pending = { committed: true };
      },
      onStateChange: (state) => {
        phase = state.phase;
        if (pending === null) return;
        const action = resolvePendingVoiceSend(state.phase, pending.committed);
        if (action === "clear") {
          pending = null;
          backgroundSend.cancel();
        } else if (action === "fire") {
          readyToSend.resolve();
        }
      },
    });

    await controller.start();
    expect(phase).toBe("recording");

    // Tapping Send queues the iOS background task immediately, before stop or app backgrounding.
    backgroundSend.begin();
    pending = { committed: false };
    const stopping = controller.stop();
    expect(calls).toEqual([[1, true]]);

    controller.appMovedToBackground();
    attach.resolve();
    await readyToSend.promise;
    expect(calls).toEqual([[1, true]]);

    // Claiming clears the queued slot without ending the active background task early.
    const sending = backgroundSend.run(
      () => {
        pending = null;
        backgroundSend.cancel();
      },
      () => deliver.promise,
    );
    expect(calls).toEqual([[1, true]]);

    deliver.resolve();
    await sending;
    expect(calls).toEqual([
      [1, true],
      [1, false],
    ]);

    releaseMic.resolve();
    await stopping;
  });

  it("releases on send failure, cancellation before fire, and tracks overlapping sends independently", async () => {
    const calls: Array<readonly [number, boolean]> = [];
    const backgroundSend = createVoiceBackgroundSend((id, active) => {
      calls.push([id, active]);
    });

    // Cancellation before firing ends the queued task once.
    backgroundSend.begin();
    backgroundSend.cancel();
    backgroundSend.cancel();
    expect(calls).toEqual([
      [1, true],
      [1, false],
    ]);

    // Delivery rejection still ends the background task.
    backgroundSend.begin();
    await expect(
      backgroundSend.run(
        () => backgroundSend.cancel(),
        () => Promise.reject(new Error("upload failed")),
      ),
    ).rejects.toThrow("upload failed");
    expect(calls).toEqual([
      [1, true],
      [1, false],
      [2, true],
      [2, false],
    ]);

    // Overlapping sends hold distinct ids so the first finishing does not end the second.
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    backgroundSend.begin();
    const runFirst = backgroundSend.run(
      () => backgroundSend.cancel(),
      () => first.promise,
    );
    backgroundSend.begin();
    const runSecond = backgroundSend.run(
      () => backgroundSend.cancel(),
      () => second.promise,
    );

    first.resolve();
    await runFirst;
    expect(calls.slice(4)).toEqual([
      [3, true],
      [4, true],
      [3, false],
    ]);

    second.resolve();
    await runSecond;
    expect(calls.slice(4)).toEqual([
      [3, true],
      [4, true],
      [3, false],
      [4, false],
    ]);
  });
});
