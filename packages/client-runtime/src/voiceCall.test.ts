import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createVoiceCallController,
  type VoiceCallAvailability,
  type VoiceCallSttCallbacks,
  type VoiceCallTtsCallbacks,
} from "./voiceCall.ts";

function createHarness(options?: {
  sttAvailability?: VoiceCallAvailability;
  ttsAvailability?: VoiceCallAvailability;
  sendResult?: boolean;
}) {
  let sttCallbacks: VoiceCallSttCallbacks | null = null;
  let ttsCallbacks: VoiceCallTtsCallbacks | null = null;
  let bargeInCallback: (() => void) | null = null;

  const sttStart = vi.fn(async (callbacks: VoiceCallSttCallbacks) => {
    sttCallbacks = callbacks;
    callbacks.onListening();
  });
  const sttStop = vi.fn(async () => {});
  const sttCancel = vi.fn(() => {
    sttCallbacks = null;
  });

  const ttsPrime = vi.fn();
  const ttsSpeak = vi.fn(async (_id: string, _text: string, callbacks: VoiceCallTtsCallbacks) => {
    ttsCallbacks = callbacks;
  });
  const ttsStop = vi.fn(() => {
    ttsCallbacks = null;
  });

  const bargeInCleanup = vi.fn(() => {
    bargeInCallback = null;
  });
  const bargeInStart = vi.fn((onSpeechDetected: () => void) => {
    bargeInCallback = onSpeechDetected;
    return bargeInCleanup;
  });

  const sendText = vi.fn(() => options?.sendResult ?? true);
  const interrupt = vi.fn();

  const controller = createVoiceCallController({
    stt: {
      checkAvailability: async () => options?.sttAvailability ?? { ok: true },
      startListening: sttStart,
      stopListening: sttStop,
      cancelListening: sttCancel,
    },
    tts: {
      checkAvailability: async () => options?.ttsAvailability ?? { ok: true },
      primeAudio: ttsPrime,
      speak: ttsSpeak,
      stop: ttsStop,
    },
    bargeInMonitor: {
      start: bargeInStart,
    },
    thread: {
      sendText,
      interrupt,
    },
    timing: {
      silenceAutoSendMs: 1_500,
      minUtteranceMs: 800,
      vadCheckIntervalMs: 100,
      resumeListeningDelayMs: 250,
      settleSpeakDelayMs: 1_200,
    },
  });

  return {
    controller,
    sttStart,
    sttStop,
    sttCancel,
    ttsPrime,
    ttsSpeak,
    ttsStop,
    bargeInStart,
    bargeInCleanup,
    sendText,
    interrupt,
    getSttCallbacks: () => sttCallbacks,
    getTtsCallbacks: () => ttsCallbacks,
    triggerVoiceBargeIn: () => bargeInCallback?.(),
  };
}

describe("createVoiceCallController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("completes a full hands-free turn: silence auto-send -> send -> speak -> resume listening", async () => {
    const h = createHarness();
    h.controller.syncThread({
      threadKey: "env:thread-1",
      messages: [{ id: "m-old", role: "assistant", text: "Earlier reply", streaming: false }],
      phase: "ready",
      runtimeStatus: null,
      latestRunStatus: "completed",
    });

    await h.controller.startCall();
    expect(h.ttsPrime).toHaveBeenCalledTimes(1);
    expect(h.controller.getSnapshot().active).toBe(true);
    expect(h.controller.getSnapshot().status).toBe("listening");

    // User speaks and partial transcript arrives.
    h.getSttCallbacks()?.onLevel(0.4);
    h.getSttCallbacks()?.onPartial("Check the failing tests");
    expect(h.controller.getSnapshot().transcriptPreview).toBe("Check the failing tests");
    expect(h.controller.getSnapshot().level).toBe(0.4);

    // After silenceAutoSendMs of quiet, VAD auto-finalizes the turn.
    await vi.advanceTimersByTimeAsync(1_600);
    expect(h.sttStop).toHaveBeenCalledTimes(1);
    expect(h.controller.getSnapshot().status).toBe("finalizing");

    // Final transcript is sent as a normal thread message.
    h.getSttCallbacks()?.onFinal("Check the failing tests");
    expect(h.sendText).toHaveBeenCalledWith("Check the failing tests");
    expect(h.controller.getSnapshot().status).toBe("thinking");

    // Streaming reply does not start speaking yet.
    h.controller.syncThread({
      threadKey: "env:thread-1",
      messages: [
        { id: "m-old", role: "assistant", text: "Earlier reply", streaming: false },
        { id: "m-new", role: "assistant", text: "Running...", streaming: true },
      ],
      phase: "running",
      runtimeStatus: "running",
      latestRunStatus: "running",
    });
    expect(h.ttsSpeak).not.toHaveBeenCalled();

    // Completed reply starts TTS and barge-in monitor.
    h.controller.syncThread({
      threadKey: "env:thread-1",
      messages: [
        { id: "m-old", role: "assistant", text: "Earlier reply", streaming: false },
        { id: "m-new", role: "assistant", text: "All tests pass now.", streaming: false },
      ],
      phase: "ready",
      runtimeStatus: null,
      latestRunStatus: "completed",
    });
    expect(h.ttsSpeak).toHaveBeenCalledWith(
      "voice-call:env:thread-1:m-new",
      "All tests pass now.",
      expect.any(Object),
    );
    expect(h.controller.getSnapshot().status).toBe("speaking");
    expect(h.bargeInStart).toHaveBeenCalledTimes(1);

    // When TTS ends, listening automatically resumes after the echo-settle delay.
    h.getTtsCallbacks()?.onEnded();
    expect(h.bargeInCleanup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(h.sttStart).toHaveBeenCalledTimes(2);
    expect(h.controller.getSnapshot().status).toBe("listening");
  });

  it("supports barge-in by talking during playback and by tapping during thinking", async () => {
    const h = createHarness();
    h.controller.syncThread({
      threadKey: "env:thread-1",
      messages: [],
      phase: "ready",
      runtimeStatus: null,
      latestRunStatus: null,
    });

    await h.controller.startCall();
    h.getSttCallbacks()?.onFinal("Explain the diff");
    h.controller.syncThread({
      threadKey: "env:thread-1",
      messages: [{ id: "m-1", role: "assistant", text: "Here is the diff.", streaming: false }],
      phase: "ready",
      runtimeStatus: null,
      latestRunStatus: "completed",
    });
    expect(h.controller.getSnapshot().status).toBe("speaking");

    // Talking triggers barge-in: stops TTS and resumes listening immediately.
    h.triggerVoiceBargeIn();
    expect(h.ttsStop).toHaveBeenCalled();
    expect(h.controller.getSnapshot().status).toBe("listening");

    // Next turn enters thinking, then tap barge-in interrupts the agent run.
    h.getSttCallbacks()?.onFinal("Actually stop");
    expect(h.controller.getSnapshot().status).toBe("thinking");
    h.controller.bargeIn();
    expect(h.interrupt).toHaveBeenCalledTimes(1);
    expect(h.controller.getSnapshot().status).toBe("listening");
  });

  it("handles mute/unmute and does not resume listening while muted", async () => {
    const h = createHarness();
    await h.controller.startCall();
    expect(h.controller.getSnapshot().status).toBe("listening");

    h.controller.toggleMute();
    expect(h.controller.getSnapshot().muted).toBe(true);
    expect(h.controller.getSnapshot().status).toBe("muted");
    expect(h.sttCancel).toHaveBeenCalled();

    h.controller.toggleMute();
    expect(h.controller.getSnapshot().muted).toBe(false);
    expect(h.controller.getSnapshot().status).toBe("listening");
  });

  it("auto hangs up when switching threads, except when a draft becomes a real thread", async () => {
    const h = createHarness();
    h.controller.syncThread({
      threadKey: "draft:new-1",
      messages: [],
      phase: "ready",
      runtimeStatus: null,
      latestRunStatus: null,
    });
    await h.controller.startCall();
    h.getSttCallbacks()?.onFinal("Hello from draft");

    // Draft promotes to real thread key while waiting for reply: stays active.
    h.controller.syncThread({
      threadKey: "env:thread-real",
      messages: [],
      phase: "running",
      runtimeStatus: "running",
      latestRunStatus: "running",
    });
    expect(h.controller.getSnapshot().active).toBe(true);
    expect(h.controller.getSnapshot().threadKey).toBe("env:thread-real");

    // Switching to another thread hangs up automatically.
    h.controller.syncThread({
      threadKey: "env:thread-other",
      messages: [],
      phase: "ready",
      runtimeStatus: null,
      latestRunStatus: null,
    });
    expect(h.controller.getSnapshot().active).toBe(false);
    expect(h.controller.getSnapshot().status).toBe("idle");
  });

  it("surfaces clear errors when STT or TTS is unavailable", async () => {
    const noStt = createHarness({
      sttAvailability: { ok: false, error: "Dictation is not configured." },
    });
    await noStt.controller.startCall();
    expect(noStt.controller.getSnapshot()).toMatchObject({
      active: false,
      status: "error",
      error: "Dictation is not configured.",
    });

    noStt.controller.dismissError();
    expect(noStt.controller.getSnapshot().status).toBe("idle");
    expect(noStt.controller.getSnapshot().error).toBeNull();

    const noTts = createHarness({
      ttsAvailability: { ok: false, error: "Read aloud is not configured." },
    });
    await noTts.controller.startCall();
    expect(noTts.controller.getSnapshot()).toMatchObject({
      active: false,
      status: "error",
      error: "Read aloud is not configured.",
    });
  });

  it("resumes listening cleanly when a finalized turn produces an empty transcript", async () => {
    const h = createHarness();
    await h.controller.startCall();
    h.getSttCallbacks()?.onFinal("   ");
    expect(h.sendText).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(h.sttStart).toHaveBeenCalledTimes(2);
    expect(h.controller.getSnapshot().status).toBe("listening");
  });
});
