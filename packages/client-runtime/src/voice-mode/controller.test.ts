import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  VOICE_MODE_SUBMIT_TIMEOUT_MS,
  VoiceModeController,
  type VoiceModeBlocker,
  type VoiceModeInterruption,
  type VoiceModeMicrophone,
  type VoiceModeReply,
  type VoiceModeState,
  type VoiceModeSubmission,
  type VoiceModeTranscript,
} from "./controller.ts";
import { VOICE_MODE_ENDPOINTING } from "./endpointing.ts";
import type { VoiceModeThread } from "./reply.ts";

const THREAD_A1: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment-a"),
  threadId: ThreadId.make("thread-1"),
};
const THREAD_B1: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment-b"),
  threadId: ThreadId.make("thread-1"),
};

const { speechLevel, minSpeechMs, endOfSpeechMs } = VOICE_MODE_ENDPOINTING;
const SPEECH = 0.4;
const NOISE = speechLevel / 2;
const LEVEL_INTERVAL_MS = 50;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** Settles after the controller's own reaction to `promise`, which it registered first. */
const after = (promise: unknown) =>
  Promise.resolve(promise).then(
    () => undefined,
    () => undefined,
  );

const sent = (messageId: string): VoiceModeSubmission => ({
  kind: "sent",
  messageId: MessageId.make(messageId),
});

class FakeMicrophone implements VoiceModeMicrophone {
  live = true;
  readonly listeners = new Set<(reason: VoiceModeInterruption) => void>();
  readonly transcriptListeners = new Set<(transcript: VoiceModeTranscript) => void>();
  readonly levelListeners = new Set<(level: number) => void>();
  readonly release = vi.fn(() => {
    this.live = false;
  });
  readonly finish = vi.fn();
  readonly onLevel?: (listener: (level: number) => void) => () => void;
  private readonly clock: { now: number };
  constructor(clock = { now: 0 }, options: { readonly levels?: boolean } = {}) {
    this.clock = clock;
    if (options.levels !== false)
      this.onLevel = (listener) => {
        this.levelListeners.add(listener);
        return () => this.levelListeners.delete(listener);
      };
  }
  onInterrupted(listener: (reason: VoiceModeInterruption) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onTranscript(listener: (transcript: VoiceModeTranscript) => void) {
    this.transcriptListeners.add(listener);
    return () => this.transcriptListeners.delete(listener);
  }
  interrupt(reason: VoiceModeInterruption = "microphone-disconnected") {
    this.live = false;
    for (const listener of this.listeners) listener(reason);
  }
  hear(text: string, final: boolean) {
    for (const listener of this.transcriptListeners) listener({ text, final });
  }
  /** Reports `level` at the meter's pace for `ms`, advancing the shared clock. */
  level(level: number, ms: number) {
    for (let elapsed = 0; elapsed < ms; elapsed += LEVEL_INTERVAL_MS) {
      this.clock.now += LEVEL_INTERVAL_MS;
      for (const listener of this.levelListeners) listener(level);
    }
  }
}

type Run = VoiceModeThread["runs"][number];
type Message = VoiceModeThread["messages"][number];

const run = (id: string, userMessageId: string, status: Run["status"]): Run => ({
  id: RunId.make(id),
  userMessageId: MessageId.make(userMessageId),
  status,
});
const message = (
  id: string,
  role: Message["role"],
  runId: string | null,
  text: string,
  streaming = false,
): Message => ({
  id: MessageId.make(id),
  role,
  runId: runId === null ? null : RunId.make(runId),
  text,
  streaming,
});
const answer = (messageId: string, phase: "commentary" | "partial_answer" | "final_answer") => ({
  type: "assistant_message",
  messageId: MessageId.make(messageId),
  phase,
});

const EARLIER: VoiceModeThread = {
  runs: [run("run-0", "user-0", "completed")],
  messages: [
    message("user-0", "user", "run-0", "Hi"),
    message("reply-0", "assistant", "run-0", "Hello"),
  ],
  turnItems: [answer("reply-0", "final_answer")],
};

/** `thread` with a completed turn: user message `user-n` answered by `reply-n`. */
const withTurn = (thread: VoiceModeThread, n: number, text: string, reply: string) => ({
  runs: [...thread.runs, run(`run-${n}`, `user-${n}`, "completed")],
  messages: [
    ...thread.messages,
    message(`user-${n}`, "user", `run-${n}`, text),
    message(`reply-${n}`, "assistant", `run-${n}`, reply),
  ],
  turnItems: [...thread.turnItems, answer(`reply-${n}`, "final_answer")],
});

function createHarness(options: { readonly endOfSpeechMs?: () => number } = {}) {
  const clock = { now: 0 };
  const requests: Array<{
    readonly signal: AbortSignal;
    readonly grant: (microphone: VoiceModeMicrophone) => void;
    readonly deny: (error: unknown) => void;
  }> = [];
  const states: VoiceModeState[] = [];
  const sends: Array<{ readonly resolve: (result: VoiceModeSubmission) => void }> = [];
  const submit = vi.fn((_session: ScopedThreadRef, _text: string) => {
    const submission = deferred<VoiceModeSubmission>();
    sends.push({ resolve: submission.resolve });
    return submission.promise;
  });
  const readings: Array<{
    readonly signal: AbortSignal;
    readonly finish: () => void;
    /** Something other than Voice Mode, such as the reply's own Read aloud button, stopped it. */
    readonly stopElsewhere: () => void;
  }> = [];
  const speak = vi.fn((_session: ScopedThreadRef, _reply: VoiceModeReply, signal: AbortSignal) => {
    const played = deferred<boolean>();
    readings.push({
      signal,
      finish: () => played.resolve(true),
      stopElsewhere: () => played.resolve(false),
    });
    return played.promise;
  });
  let thread = EARLIER;
  const threadListeners = new Set<(thread: VoiceModeThread) => void>();
  const blocker: { current: VoiceModeBlocker | null } = { current: null };
  const readBlocker = vi.fn((_session: ScopedThreadRef, _transcript?: string) => blocker.current);
  const controller = new VoiceModeController({
    readBlocker,
    openMicrophone: (signal) => {
      const permission = deferred<VoiceModeMicrophone>();
      requests.push({ signal, grant: permission.resolve, deny: permission.reject });
      return permission.promise;
    },
    submit,
    watchThread: (_session, listener) => {
      threadListeners.add(listener);
      listener(thread);
      return () => threadListeners.delete(listener);
    },
    speak,
    onStateChange: (state) => states.push(state),
    ...(options.endOfSpeechMs ? { endOfSpeechMs: options.endOfSpeechMs } : {}),
    now: () => clock.now,
  });
  const emit = (next: VoiceModeThread) => {
    thread = next;
    for (const listener of threadListeners) listener(next);
  };
  return {
    clock,
    controller,
    requests,
    states,
    submit,
    sends,
    speak,
    readings,
    emit,
    threadListeners,
    blocker,
    readBlocker,
    get thread() {
      return thread;
    },
  };
}

type Harness = ReturnType<typeof createHarness>;

/** Grants the microphone that the latest request asked for. */
async function grant(harness: Harness, pending: Promise<void>, microphone?: FakeMicrophone) {
  const granted = microphone ?? new FakeMicrophone(harness.clock);
  harness.requests.at(-1)!.grant(granted);
  await pending;
  return granted;
}

const listening = (harness: Harness, microphone?: FakeMicrophone) =>
  grant(harness, harness.controller.start(THREAD_A1), microphone);

/** Says something hands-free: silence, speech, and enough trailing silence to end it. */
function speakHandsFree(microphone: FakeMicrophone) {
  microphone.level(0, 1_000);
  microphone.level(SPEECH, 800);
  microphone.level(0, endOfSpeechMs + LEVEL_INTERVAL_MS);
}

describe("VoiceModeController", () => {
  it.each([
    ["the session ends", (controller: VoiceModeController) => controller.end()],
    [
      "the same thread id is opened in another environment",
      (controller: VoiceModeController) => controller.targetChanged(THREAD_B1),
    ],
  ])("releases a microphone granted after %s", async (_, leave) => {
    const { controller, requests, states, submit, speak } = createHarness();
    const starting = controller.start(THREAD_A1);
    expect(controller.state).toMatchObject({ phase: "starting", session: THREAD_A1 });

    leave(controller);
    expect(requests[0]!.signal.aborted).toBe(true);
    const microphone = new FakeMicrophone();
    requests[0]!.grant(microphone);
    await starting;
    microphone.hear("Rerun the test", true);

    expect(microphone.live).toBe(false);
    expect(microphone.listeners.size).toBe(0);
    expect(microphone.transcriptListeners.size).toBe(0);
    expect(microphone.levelListeners.size).toBe(0);
    expect(controller.state).toEqual({ phase: "off" });
    expect(states.map((state) => state.phase)).toEqual(["starting", "off"]);
    expect(submit).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
  });

  it("never attaches a stale grant to a new session on the same thread id", async () => {
    const { controller, requests, submit, speak } = createHarness();
    const startingA = controller.start(THREAD_A1);
    controller.targetChanged(THREAD_B1);
    const startingB = controller.start(THREAD_B1);

    const microphoneA = new FakeMicrophone();
    requests[0]!.grant(microphoneA);
    await startingA;
    microphoneA.hear("Rerun the test", true);
    expect(microphoneA.live).toBe(false);
    expect(controller.state).toMatchObject({ phase: "starting", session: THREAD_B1 });

    const microphoneB = new FakeMicrophone();
    requests[1]!.grant(microphoneB);
    await startingB;
    expect(controller.state).toMatchObject({ phase: "listening", session: THREAD_B1 });
    expect(microphoneB.live).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
  });

  it("opens and releases the microphone once across double start and double end", async () => {
    const { controller, requests, states } = createHarness();
    const first = controller.start(THREAD_A1);
    const second = controller.start(THREAD_A1);
    expect(requests).toHaveLength(1);
    const microphone = new FakeMicrophone();
    requests[0]!.grant(microphone);
    await Promise.all([first, second]);

    controller.end();
    controller.end();
    expect(microphone.release).toHaveBeenCalledOnce();
    expect(microphone.listeners.size).toBe(0);
    expect(states.map((state) => state.phase)).toEqual(["starting", "listening", "off"]);
  });

  it("pauses on denial or interruption and reopens the microphone only on explicit resume", async () => {
    const { controller, requests } = createHarness();
    const starting = controller.start(THREAD_A1);
    requests[0]!.deny(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
    await starting;
    expect(controller.state).toMatchObject({ phase: "paused", reason: "microphone-blocked" });
    controller.targetChanged(THREAD_A1);
    expect(requests).toHaveLength(1);

    const resuming = controller.resume();
    const microphone = new FakeMicrophone();
    requests[1]!.grant(microphone);
    await resuming;
    expect(controller.state).toMatchObject({ phase: "listening", session: { id: 1 } });

    microphone.interrupt();
    expect(controller.state).toMatchObject({ phase: "paused", reason: "microphone-disconnected" });
    expect(microphone.release).toHaveBeenCalledOnce();
    expect(microphone.listeners.size).toBe(0);
    expect(requests).toHaveLength(2);
  });

  it("sends one final transcript, reads only its own reply once, and listens again after playback", async () => {
    const harness = createHarness();
    const { controller, requests, submit, sends, speak, readings, emit } = harness;
    const microphone = await listening(harness);

    microphone.hear("Rerun", false);
    expect(controller.state).toMatchObject({ phase: "listening", transcript: "Rerun" });
    controller.finish();
    expect(microphone.finish).toHaveBeenCalledOnce();
    expect(controller.state).toMatchObject({ phase: "finalizing" });
    microphone.hear("Rerun the login test", true);
    microphone.hear("Rerun the login test", true);
    expect(microphone.live).toBe(false);
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith(expect.objectContaining(THREAD_A1), "Rerun the login test");
    expect(controller.state).toMatchObject({ phase: "submitting" });

    const running: VoiceModeThread = {
      runs: [...EARLIER.runs, run("run-1", "user-1", "running")],
      messages: [...EARLIER.messages, message("user-1", "user", "run-1", "Rerun the login test")],
      turnItems: EARLIER.turnItems,
    };
    emit(running);
    sends[0]!.resolve(sent("user-1"));
    await after(submit.mock.results[0]!.value);
    expect(controller.state).toMatchObject({ phase: "waiting" });

    emit({
      ...running,
      messages: [...running.messages, message("late-0", "assistant", "run-0", "Unrelated")],
      turnItems: [...running.turnItems, answer("late-0", "final_answer")],
    });
    emit({
      ...running,
      messages: [...running.messages, message("note-1", "assistant", "run-1", "Running it now")],
      turnItems: [...running.turnItems, answer("note-1", "commentary")],
    });
    expect(speak).toHaveBeenCalledOnce();
    expect(speak.mock.calls[0]![1].text).toBe("Running it now");
    readings[0]!.finish();
    await after(speak.mock.results[0]!.value);
    expect(controller.state.phase).toBe("waiting");
    expect(requests).toHaveLength(1);

    const answered: VoiceModeThread = {
      runs: [...EARLIER.runs, run("run-1", "user-1", "completed")],
      messages: [
        ...running.messages,
        message("note-1", "assistant", "run-1", "Running it now"),
        message("reply-1", "assistant", "run-1", "It passes now."),
      ],
      turnItems: [
        ...running.turnItems,
        answer("note-1", "commentary"),
        answer("reply-1", "final_answer"),
      ],
    };
    emit(answered);
    emit(answered);
    expect(speak).toHaveBeenCalledTimes(2);
    expect(speak).toHaveBeenCalledWith(
      expect.objectContaining(THREAD_A1),
      { messageId: MessageId.make("reply-1"), text: "It passes now." },
      expect.any(AbortSignal),
    );
    expect(controller.state).toMatchObject({ phase: "speaking" });
    expect(harness.threadListeners.size).toBe(0);
    expect(requests).toHaveLength(1);

    readings[1]!.finish();
    await after(speak.mock.results[1]!.value);
    expect(requests).toHaveLength(2);
    expect(controller.state).toMatchObject({ phase: "starting", session: { id: 1 } });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("reads its own message's reply when another client sent the same words first", async () => {
    const harness = createHarness();
    const microphone = await listening(harness);
    harness.controller.finish();
    microphone.hear("Rerun it", true);

    const theirs = withTurn(EARLIER, 9, "Rerun it", "Their answer.");
    harness.emit(theirs);
    harness.emit({
      ...theirs,
      runs: [...theirs.runs, run("run-1", "user-1", "running")],
      messages: [...theirs.messages, message("user-1", "user", "run-1", "Rerun it")],
    });
    harness.sends[0]!.resolve(sent("user-1"));
    await after(harness.submit.mock.results[0]!.value);
    expect(harness.controller.state).toMatchObject({ phase: "waiting" });
    harness.emit(
      withTurn(withTurn(theirs, 10, "Rerun it", "Another answer."), 1, "Rerun it", "Mine."),
    );

    expect(harness.speak).toHaveBeenCalledOnce();
    expect(harness.speak.mock.calls[0]![1]).toEqual({
      messageId: MessageId.make("reply-1"),
      text: "Mine.",
    });
  });

  it.each(["draft-in-use", "thread-busy", "unsupported", "read-aloud-busy"] as const)(
    "never opens the microphone while %s, until resumed without it",
    async (reason) => {
      const harness = createHarness();
      harness.blocker.current = reason;
      await harness.controller.start(THREAD_A1);
      expect(harness.controller.state).toMatchObject({ phase: "paused", reason });
      expect(harness.requests).toHaveLength(0);

      harness.blocker.current = null;
      const resuming = harness.controller.resume();
      harness.requests[0]!.grant(new FakeMicrophone());
      await resuming;
      expect(harness.controller.state).toMatchObject({ phase: "listening" });
    },
  );

  it("never restarts capture over another reading that began during its own", async () => {
    const harness = createHarness();
    const microphone = await listening(harness);
    harness.controller.finish();
    microphone.hear("Rerun it", true);
    harness.sends[0]!.resolve(sent("user-1"));
    await after(harness.submit.mock.results[0]!.value);
    harness.emit(withTurn(EARLIER, 1, "Rerun it", "Done."));
    expect(harness.controller.state).toMatchObject({ phase: "speaking" });

    harness.blocker.current = "read-aloud-busy";
    harness.readings[0]!.finish();
    await after(harness.speak.mock.results[0]!.value);
    expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "read-aloud-busy" });
    expect(harness.requests).toHaveLength(1);
  });

  it("never sends an empty transcript", async () => {
    const harness = createHarness();
    const microphone = await listening(harness);
    harness.controller.finish();
    microphone.hear("  ", true);
    expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "no-speech" });
    expect(harness.submit).not.toHaveBeenCalled();
  });

  it.each([
    ["the composer declines the send", { kind: "blocked" } as const, "send-blocked"],
    ["the send may not have reached the thread", { kind: "uncertain" } as const, "send-uncertain"],
  ])("pauses with the transcript kept when %s", async (_, result, reason) => {
    const harness = createHarness();
    const microphone = await listening(harness);
    harness.controller.finish();
    microphone.hear("Rerun it", true);
    // Someone else's identical words must not stand in for a send that failed.
    harness.emit(withTurn(EARLIER, 9, "Rerun it", "Their answer."));
    harness.sends[0]!.resolve(result);
    await after(harness.submit.mock.results[0]!.value);

    expect(harness.controller.state).toMatchObject({
      phase: "paused",
      reason,
      transcript: "Rerun it",
    });
    expect(harness.threadListeners.size).toBe(0);
    expect(harness.speak).not.toHaveBeenCalled();
    expect(harness.submit).toHaveBeenCalledOnce();
    expect(harness.requests).toHaveLength(1);
  });

  it("pauses with the transcript kept when its turn ends without an answer", async () => {
    const harness = createHarness();
    const microphone = await listening(harness);
    harness.controller.finish();
    microphone.hear("Rerun it", true);
    harness.sends[0]!.resolve(sent("user-1"));
    await after(harness.submit.mock.results[0]!.value);
    harness.emit({
      runs: [...EARLIER.runs, run("run-1", "user-1", "failed")],
      messages: [...EARLIER.messages, message("user-1", "user", "run-1", "Rerun it")],
      turnItems: EARLIER.turnItems,
    });
    expect(harness.controller.state).toMatchObject({
      phase: "paused",
      reason: "no-reply",
      transcript: "Rerun it",
    });
    expect(harness.speak).not.toHaveBeenCalled();
  });

  it("pauses without resending when the send fails with no answer from the thread", async () => {
    const harness = createHarness();
    harness.submit.mockRejectedValueOnce(new Error("socket closed"));
    const microphone = await listening(harness);
    harness.controller.finish();
    microphone.hear("Rerun it", true);
    await after(harness.submit.mock.results[0]!.value);
    expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "send-uncertain" });
    expect(harness.submit).toHaveBeenCalledOnce();
  });

  it("stops playback on end and does not listen again", async () => {
    const harness = createHarness();
    const microphone = await listening(harness);
    harness.controller.finish();
    microphone.hear("Rerun it", true);
    harness.emit(withTurn(EARLIER, 1, "Rerun it", "Done."));
    harness.sends[0]!.resolve(sent("user-1"));
    await after(harness.submit.mock.results[0]!.value);
    expect(harness.controller.state).toMatchObject({ phase: "speaking" });

    harness.controller.end();
    expect(harness.readings[0]!.signal.aborted).toBe(true);
    harness.readings[0]!.finish();
    await after(harness.speak.mock.results[0]!.value);
    expect(harness.controller.state).toEqual({ phase: "off" });
    expect(harness.requests).toHaveLength(1);
  });

  it("pauses instead of listening when playback fails", async () => {
    const harness = createHarness();
    harness.speak.mockRejectedValueOnce(new Error("Enable read aloud in Settings → Voice."));
    const microphone = await listening(harness);
    harness.controller.finish();
    microphone.hear("Rerun it", true);
    harness.sends[0]!.resolve(sent("user-1"));
    await after(harness.submit.mock.results[0]!.value);
    harness.emit(withTurn(EARLIER, 1, "Rerun it", "Done."));
    await after(harness.speak.mock.results[0]!.value);
    expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "playback-failed" });
    expect(harness.requests).toHaveLength(1);
  });

  it("ignores a send and reply that arrive after the session ended", async () => {
    const harness = createHarness();
    const microphone = await listening(harness);
    harness.controller.finish();
    microphone.hear("Rerun it", true);
    harness.controller.end();
    harness.emit(withTurn(EARLIER, 1, "Rerun it", "Done."));
    harness.sends[0]!.resolve(sent("user-1"));
    await after(harness.submit.mock.results[0]!.value);
    expect(harness.controller.state).toEqual({ phase: "off" });
    expect(harness.threadListeners.size).toBe(0);
    expect(harness.speak).not.toHaveBeenCalled();
  });

  it.each(["thread-busy", "approval-pending", "draft-in-use"] as const)(
    "rechecks the thread before sending and pauses with the transcript kept when %s",
    async (reason) => {
      const harness = createHarness();
      const microphone = await listening(harness);
      harness.controller.finish();
      harness.blocker.current = reason;
      microphone.hear("Rerun it", true);

      expect(harness.readBlocker).toHaveBeenLastCalledWith(
        expect.objectContaining(THREAD_A1),
        "Rerun it",
      );
      expect(harness.controller.state).toMatchObject({
        phase: "paused",
        reason,
        transcript: "Rerun it",
      });
      expect(harness.submit).not.toHaveBeenCalled();
      expect(harness.requests).toHaveLength(1);
    },
  );

  it("gives up on a send that never settles, keeps the transcript, and never resends or reads", async () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness();
      const microphone = await listening(harness);
      harness.controller.finish();
      microphone.hear("Rerun it", true);
      vi.advanceTimersByTime(VOICE_MODE_SUBMIT_TIMEOUT_MS - 1);
      expect(harness.controller.state).toMatchObject({ phase: "submitting" });

      vi.advanceTimersByTime(1);
      expect(harness.controller.state).toMatchObject({
        phase: "paused",
        reason: "send-uncertain",
        transcript: "Rerun it",
      });
      harness.sends[0]!.resolve(sent("user-1"));
      await after(harness.submit.mock.results[0]!.value);
      harness.emit(withTurn(EARLIER, 1, "Rerun it", "Done."));
      expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "send-uncertain" });
      expect(harness.submit).toHaveBeenCalledOnce();
      expect(harness.speak).not.toHaveBeenCalled();
      expect(harness.requests).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps waiting for the reply once a send settled in time", async () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness();
      const microphone = await listening(harness);
      harness.controller.finish();
      microphone.hear("Rerun it", true);
      harness.sends[0]!.resolve(sent("user-1"));
      await after(harness.submit.mock.results[0]!.value);
      vi.advanceTimersByTime(VOICE_MODE_SUBMIT_TIMEOUT_MS * 2);
      expect(harness.controller.state).toMatchObject({ phase: "waiting" });
      harness.emit(withTurn(EARLIER, 1, "Rerun it", "Done."));
      expect(harness.speak).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["starting", "listening", "finalizing"] as const)(
    "mute while %s drops the utterance and releases the microphone until resumed",
    async (phase) => {
      const harness = createHarness();
      const starting = harness.controller.start(THREAD_A1);
      let microphone: FakeMicrophone | null = null;
      if (phase !== "starting") {
        microphone = await grant(harness, starting);
        if (phase === "finalizing") harness.controller.finish();
      }
      expect(harness.controller.state).toMatchObject({ phase });

      harness.controller.mute();
      expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "muted" });
      expect(harness.requests[0]!.signal.aborted).toBe(true);
      if (microphone) {
        expect(microphone.release).toHaveBeenCalledOnce();
        microphone.hear("Rerun it", true);
      }
      expect(harness.submit).not.toHaveBeenCalled();
      expect(harness.controller.state).not.toHaveProperty("transcript");

      const resuming = harness.controller.resume();
      expect(harness.requests).toHaveLength(2);
      await grant(harness, resuming);
      expect(harness.controller.state).toMatchObject({ phase: "listening" });
    },
  );

  it("stop reading ends playback only and waits for resume before listening", async () => {
    const harness = createHarness();
    const microphone = await listening(harness);
    harness.controller.finish();
    microphone.hear("Rerun it", true);
    harness.sends[0]!.resolve(sent("user-1"));
    await after(harness.submit.mock.results[0]!.value);
    harness.emit(withTurn(EARLIER, 1, "Rerun it", "Done."));
    expect(harness.controller.state).toMatchObject({ phase: "speaking" });
    harness.controller.mute();
    expect(harness.controller.state).toMatchObject({ phase: "speaking" });

    harness.controller.stopReading();
    expect(harness.readings[0]!.signal.aborted).toBe(true);
    expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "reading-stopped" });
    harness.readings[0]!.finish();
    await after(harness.speak.mock.results[0]!.value);
    expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "reading-stopped" });
    expect(harness.requests).toHaveLength(1);

    const resuming = harness.controller.resume();
    await grant(harness, resuming);
    expect(harness.controller.state).toMatchObject({ phase: "listening" });
    expect(harness.submit).toHaveBeenCalledOnce();
  });
});

describe("VoiceModeController suspension", () => {
  /** Brings a session to `phase`, returning the microphone it heard the turn on. */
  async function reach(
    harness: Harness,
    phase: "starting" | "listening" | "finalizing" | "waiting" | "speaking",
  ) {
    if (phase === "starting") {
      void harness.controller.start(THREAD_A1);
      return null;
    }
    const microphone = await listening(harness);
    if (phase === "listening") return microphone;
    harness.controller.finish();
    if (phase === "finalizing") return microphone;
    microphone.hear("Rerun it", true);
    harness.sends[0]!.resolve(sent("user-1"));
    await after(harness.submit.mock.results[0]!.value);
    if (phase === "speaking") harness.emit(withTurn(EARLIER, 1, "Rerun it", "Done."));
    return microphone;
  }

  it.each([
    ["starting", "backgrounded"],
    ["listening", "screen-left"],
    ["finalizing", "disconnected"],
    ["waiting", "backgrounded"],
    ["speaking", "disconnected"],
  ] as const)(
    "stops everything while %s when %s, sends and reads nothing more, and waits for resume",
    async (phase, reason) => {
      const harness = createHarness();
      const microphone = await reach(harness, phase);
      expect(harness.controller.state).toMatchObject({ phase });
      const sends = harness.submit.mock.calls.length;

      harness.controller.suspend(reason);
      expect(harness.controller.state).toMatchObject({ phase: "paused", reason });
      expect(harness.controller.state).not.toHaveProperty("transcript");
      expect(harness.requests[0]!.signal.aborted).toBe(true);
      if (microphone) expect(microphone.release).toHaveBeenCalledOnce();
      if (phase === "speaking") expect(harness.readings[0]!.signal.aborted).toBe(true);
      expect(harness.threadListeners.size).toBe(0);

      microphone?.hear("Rerun it", true);
      harness.readings[0]?.finish();
      await after(harness.speak.mock.results[0]?.value);
      harness.emit(withTurn(EARLIER, 1, "Rerun it", "Done."));
      expect(harness.submit).toHaveBeenCalledTimes(sends);
      expect(harness.speak).toHaveBeenCalledTimes(phase === "speaking" ? 1 : 0);
      expect(harness.requests).toHaveLength(1);
      expect(harness.controller.state).toMatchObject({ phase: "paused", reason });

      const resuming = harness.controller.resume();
      expect(harness.requests).toHaveLength(2);
      await grant(harness, resuming);
      expect(harness.controller.state).toMatchObject({ phase: "listening" });
    },
  );

  it.each([
    ["was accepted", sent("user-1"), { reason: "backgrounded" }],
    [
      "was declined",
      { kind: "blocked" } as const,
      { reason: "send-blocked", transcript: "Rerun it" },
    ],
    [
      "may not have arrived",
      { kind: "uncertain" } as const,
      { reason: "send-uncertain", transcript: "Rerun it" },
    ],
  ])(
    "while sending, waits to say whether the message %s and never reads its reply",
    async (_, result, paused) => {
      const harness = createHarness();
      const microphone = await listening(harness);
      harness.controller.finish();
      microphone.hear("Rerun it", true);
      const pending = harness.controller.state;
      expect(harness.controller.canDispatch(pending, "Rerun it")).toBe(true);
      harness.controller.suspend("backgrounded");
      expect(harness.controller.canDispatch(pending, "Rerun it")).toBe(false);
      expect(harness.controller.state).toMatchObject({ phase: "submitting" });

      harness.emit(withTurn(EARLIER, 1, "Rerun it", "Done."));
      harness.sends[0]!.resolve(result);
      await after(harness.submit.mock.results[0]!.value);
      expect(harness.controller.state).toEqual({
        phase: "paused",
        session: expect.objectContaining(THREAD_A1),
        ...paused,
      });
      expect(harness.threadListeners.size).toBe(0);
      expect(harness.speak).not.toHaveBeenCalled();
      expect(harness.requests).toHaveLength(1);
    },
  );

  it("keeps an earlier pause and its transcript, and does nothing once ended", async () => {
    const harness = createHarness();
    const microphone = await listening(harness);
    harness.controller.finish();
    harness.blocker.current = "approval-pending";
    microphone.hear("Rerun it", true);
    harness.controller.suspend("backgrounded");
    expect(harness.controller.state).toMatchObject({
      phase: "paused",
      reason: "approval-pending",
      transcript: "Rerun it",
    });

    harness.controller.end();
    harness.controller.suspend("backgrounded");
    expect(harness.controller.state).toEqual({ phase: "off" });
  });
});

describe("VoiceModeController hands-free", () => {
  it("ends an utterance once after trailing silence, not at a pause to think", async () => {
    const harness = createHarness();
    const microphone = await listening(harness);

    microphone.level(0, 10_000);
    microphone.level(NOISE, 2_000);
    expect(microphone.finish).not.toHaveBeenCalled();

    microphone.level(SPEECH, 900);
    microphone.level(0, endOfSpeechMs - 300);
    microphone.level(SPEECH, 700);
    microphone.level(0, endOfSpeechMs - LEVEL_INTERVAL_MS);
    expect(microphone.finish).not.toHaveBeenCalled();
    expect(harness.controller.state).toMatchObject({ phase: "listening" });

    microphone.level(0, LEVEL_INTERVAL_MS);
    expect(microphone.finish).toHaveBeenCalledOnce();
    expect(harness.controller.state).toMatchObject({ phase: "finalizing" });
    microphone.level(SPEECH, 600);
    microphone.level(0, endOfSpeechMs * 2);
    harness.controller.finish();
    expect(microphone.finish).toHaveBeenCalledOnce();
    expect(harness.submit).not.toHaveBeenCalled();
  });

  it("never ends an utterance on a sound too short to be speech", async () => {
    const harness = createHarness();
    const microphone = await listening(harness);
    microphone.level(SPEECH, minSpeechMs - LEVEL_INTERVAL_MS);
    microphone.level(0, endOfSpeechMs * 4);
    expect(microphone.finish).not.toHaveBeenCalled();
    expect(harness.controller.state).toMatchObject({ phase: "listening" });
  });

  it("completes three spoken turns in a row, each reading only its own reply", async () => {
    const harness = createHarness();
    let microphone = await listening(harness);
    let thread = EARLIER;
    for (const n of [1, 2, 3]) {
      speakHandsFree(microphone);
      expect(microphone.finish).toHaveBeenCalledOnce();
      microphone.hear(`Step ${n}`, true);
      expect(microphone.live).toBe(false);
      expect(harness.submit).toHaveBeenCalledTimes(n);
      expect(harness.submit).toHaveBeenLastCalledWith(expect.anything(), `Step ${n}`);

      harness.sends[n - 1]!.resolve(sent(`user-${n}`));
      await after(harness.submit.mock.results[n - 1]!.value);
      thread = withTurn(thread, n, `Step ${n}`, `Done ${n}.`);
      harness.emit(thread);
      expect(harness.speak).toHaveBeenCalledTimes(n);
      expect(harness.speak.mock.calls[n - 1]![1]).toEqual({
        messageId: MessageId.make(`reply-${n}`),
        text: `Done ${n}.`,
      });
      expect(harness.requests).toHaveLength(n);

      const reading = harness.speak.mock.results[n - 1]!.value;
      harness.readings[n - 1]!.finish();
      await after(reading);
      expect(harness.requests).toHaveLength(n + 1);
      microphone = await grant(harness, Promise.resolve());
      await after(undefined);
      expect(harness.controller.state).toMatchObject({ phase: "listening" });
    }
    expect(harness.submit).toHaveBeenCalledTimes(3);
    expect(harness.speak).toHaveBeenCalledTimes(3);
  });

  it("pauses without sending when speech ends with nothing transcribed", async () => {
    const harness = createHarness();
    const microphone = await listening(harness);
    speakHandsFree(microphone);
    microphone.hear("", true);
    expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "no-speech" });
    expect(harness.submit).not.toHaveBeenCalled();
    expect(harness.requests).toHaveLength(1);
  });

  it("sends a delayed final once, however long transcription took", async () => {
    const harness = createHarness();
    const microphone = await listening(harness);
    speakHandsFree(microphone);
    microphone.hear("Rerun", false);
    harness.clock.now += 60_000;
    microphone.hear("Rerun it", true);
    microphone.hear("Rerun it", true);
    expect(harness.submit).toHaveBeenCalledOnce();
    expect(harness.submit).toHaveBeenCalledWith(expect.anything(), "Rerun it");
  });

  it("finishes by hand when the microphone reports no levels", async () => {
    const harness = createHarness();
    const microphone = await listening(
      harness,
      new FakeMicrophone(harness.clock, { levels: false }),
    );
    expect(microphone.onLevel).toBeUndefined();
    harness.controller.finish();
    expect(microphone.finish).toHaveBeenCalledOnce();
    microphone.hear("Rerun it", true);
    expect(harness.submit).toHaveBeenCalledOnce();
  });

  it.each([
    ["the microphone disconnects", "microphone-disconnected"],
    ["transcription fails", "transcription-failed"],
    ["another reading starts", "read-aloud-busy"],
  ] as const)(
    "pauses without sending, retrying or reopening when %s while finalizing",
    async (_, reason) => {
      const harness = createHarness();
      const microphone = await listening(harness);
      speakHandsFree(microphone);
      expect(harness.controller.state).toMatchObject({ phase: "finalizing" });

      microphone.interrupt(reason);
      microphone.hear("Rerun it", true);
      expect(harness.controller.state).toMatchObject({ phase: "paused", reason });
      expect(microphone.release).toHaveBeenCalledOnce();
      expect(harness.submit).not.toHaveBeenCalled();
      expect(harness.requests).toHaveLength(1);
    },
  );
});

describe("VoiceModeController streaming replies", () => {
  const ANSWER =
    "The login test failed. It expected the dashboard.\n\n```ts\nexpect(page).toHaveURL('/dashboard');\n```\n\nIt landed on the sign-in page.";
  const REPLY = MessageId.make("reply-1");

  /** The person asked; their run streams `answer`, after commentary and a tool call. */
  async function asked(harness: Harness) {
    const microphone = await listening(harness);
    harness.controller.finish();
    microphone.hear("Why did it fail?", true);
    harness.sends[0]!.resolve(sent("user-1"));
    await after(harness.submit.mock.results[0]!.value);
    return (
      text: string,
      {
        streaming = true,
        status = "running",
      }: { streaming?: boolean; status?: Run["status"] } = {},
      phase: "partial_answer" | "final_answer" | null = "final_answer",
    ) =>
      harness.emit({
        runs: [...EARLIER.runs, run("run-1", "user-1", status)],
        messages: [
          ...EARLIER.messages,
          message("user-1", "user", "run-1", "Why did it fail?"),
          message("note-1", "assistant", "run-1", "Checking the logs."),
          message("reply-1", "assistant", "run-1", text, streaming),
        ],
        turnItems: [
          ...EARLIER.turnItems,
          { ...answer("note-1", "commentary"), delivery: "async" },
          { type: "command_execution" },
          ...(phase ? [answer("reply-1", phase)] : []),
        ],
      });
  }

  /** Ends the reading `n` and lets the controller react to it. */
  async function played(harness: Harness, n: number) {
    harness.readings[n]!.finish();
    await after(harness.speak.mock.results[n]!.value);
  }

  it("speaks live Codex items before a message exists and picks up at the unread text on completion", async () => {
    const harness = createHarness();
    const complete = await asked(harness);
    const live = {
      runs: [run("run-1", "user-1", "running")],
      messages: [],
      turnItems: [
        {
          ...answer("other", "final_answer"),
          runId: RunId.make("other"),
          text: "Another thread.",
          streaming: true,
        },
        {
          ...answer("reply-1", "final_answer"),
          runId: RunId.make("run-1"),
          text: "It failed. More",
          streaming: true,
        },
      ],
    };
    harness.emit(live);
    harness.emit(live);
    expect(harness.speak.mock.calls[0]?.[1]).toEqual({ messageId: REPLY, text: "It failed." });
    const text = "It failed. More details follow.";
    complete(text, { streaming: false, status: "completed" });
    await played(harness, 0);
    expect(harness.speak.mock.calls[1]?.[1]).toEqual({
      messageId: REPLY,
      text,
      from: "It failed. ".length,
    });
    await played(harness, 1);
    expect(harness.speak).toHaveBeenCalledTimes(2);
    expect(harness.requests).toHaveLength(2);
  });

  it("reads each settled sentence of its own answer once, skipping async notes, tools and code, then listens", async () => {
    const harness = createHarness();
    const say = await asked(harness);
    harness.emit({
      ...EARLIER,
      runs: [...EARLIER.runs, run("run-9", "user-9", "running")],
      messages: [
        ...EARLIER.messages,
        message("their-9", "assistant", "run-9", "Theirs. More", true),
      ],
      turnItems: [...EARLIER.turnItems, answer("their-9", "final_answer")],
    });
    say("The login test");
    expect(harness.speak).not.toHaveBeenCalled();
    say("The login test failed.");
    expect(harness.speak).toHaveBeenCalledOnce();

    // More text must not replay the first sentence.
    say(ANSWER.slice(0, ANSWER.indexOf(" the dashboard")));
    expect(harness.speak).toHaveBeenCalledOnce();
    expect(harness.speak.mock.calls[0]![1]).toEqual({
      messageId: REPLY,
      text: "The login test failed.",
    });
    expect(harness.controller.state).toMatchObject({ phase: "speaking", messageId: REPLY });

    // Synthesis is slow: what settles meanwhile waits for the reading in progress.
    say(ANSWER.slice(0, ANSWER.indexOf("sign-in")));
    expect(harness.speak).toHaveBeenCalledOnce();
    await played(harness, 0);
    expect(harness.speak).toHaveBeenCalledTimes(2);
    expect(harness.speak.mock.calls[1]![1]).toEqual({
      messageId: REPLY,
      text: "The login test failed. It expected the dashboard.",
      from: "The login test failed. ".length,
    });

    say(ANSWER, { streaming: false, status: "completed" });
    say(ANSWER, { streaming: false, status: "completed" });
    expect(harness.speak).toHaveBeenCalledTimes(2);
    await played(harness, 1);
    expect(harness.speak).toHaveBeenCalledTimes(3);
    expect(harness.speak.mock.calls[2]![1]).toEqual({
      messageId: REPLY,
      text: ANSWER,
      from: ANSWER.indexOf("It landed"),
    });
    expect(harness.threadListeners.size).toBe(0);
    // Capture stays off while the reply plays and between its sentences.
    expect(harness.requests).toHaveLength(1);

    await played(harness, 2);
    expect(harness.speak).toHaveBeenCalledTimes(3);
    expect(harness.requests).toHaveLength(2);
    expect(harness.controller.state).toMatchObject({ phase: "starting", session: { id: 1 } });
    expect(harness.submit).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "Stop reading, before its synthesis even resolves",
      (harness: Harness) => {
        harness.controller.stopReading();
        expect(harness.readings[1]!.signal.aborted).toBe(true);
        harness.readings[1]!.finish();
      },
    ],
    [
      "the reply's own Read aloud button",
      (harness: Harness) => harness.readings[1]!.stopElsewhere(),
    ],
  ])(
    "stops reading for good after %s during the second sentence, sending and cancelling nothing",
    async (_, interrupt) => {
      const harness = createHarness();
      const say = await asked(harness);
      say(ANSWER.slice(0, ANSWER.indexOf(" the dashboard")));
      say(ANSWER.slice(0, ANSWER.indexOf("sign-in")));
      await played(harness, 0);
      expect(harness.speak).toHaveBeenCalledTimes(2);

      interrupt(harness);
      await after(harness.speak.mock.results[1]!.value);
      expect(harness.controller.state).toMatchObject({
        phase: "paused",
        reason: "reading-stopped",
      });
      expect(harness.controller.state).not.toHaveProperty("transcript");
      expect(harness.threadListeners.size).toBe(0);

      say(ANSWER, { streaming: false, status: "completed" });
      expect(harness.speak).toHaveBeenCalledTimes(2);
      expect(harness.requests).toHaveLength(1);
      expect(harness.submit).toHaveBeenCalledOnce();
    },
  );

  it.each([null, "partial_answer", "final_answer"] as const)(
    "starts long prose before punctuation with phase %s and reads only the remainder",
    async (phase) => {
      const harness = createHarness();
      const say = await asked(harness);
      const opening = "I found the source of the login error";
      say("I found the source", {}, phase);
      expect(harness.speak).not.toHaveBeenCalled();
      say(opening + " in", {}, phase);
      expect(harness.speak.mock.calls[0]?.[1]).toEqual({ messageId: REPLY, text: opening });
      await played(harness, 0);
      const text = opening + " in the redirect.";
      say(text, {}, phase);
      expect(harness.speak.mock.calls[1]?.[1]).toEqual({
        messageId: REPLY,
        text,
        from: opening.length + 1,
      });
      say(text, { streaming: false, status: "completed" }, "final_answer");
      await played(harness, 1);
      expect(harness.speak).toHaveBeenCalledTimes(2);
      expect(harness.requests).toHaveLength(2);
    },
  );

  it("stops reading and pauses with the transcript kept when its run ends without an answer", async () => {
    const harness = createHarness();
    const say = await asked(harness);
    say(ANSWER.slice(0, ANSWER.indexOf(" the dashboard")));
    say(ANSWER.slice(0, ANSWER.indexOf(" the dashboard")), { status: "interrupted" });
    expect(harness.readings[0]!.signal.aborted).toBe(true);
    expect(harness.controller.state).toMatchObject({
      phase: "paused",
      reason: "no-reply",
      transcript: "Why did it fail?",
    });
    await played(harness, 0);
    expect(harness.speak).toHaveBeenCalledOnce();
    expect(harness.requests).toHaveLength(1);
  });

  it("uses a custom end-of-speech pause duration when configured", async () => {
    let pauseMs = 3_000;
    const harness = createHarness({ endOfSpeechMs: () => pauseMs });
    const start = harness.controller.start(THREAD_A1);
    const microphone = new FakeMicrophone(harness.clock);
    harness.requests[0]!.grant(microphone);
    await start;

    microphone.level(SPEECH, minSpeechMs + LEVEL_INTERVAL_MS);
    microphone.level(NOISE, endOfSpeechMs + LEVEL_INTERVAL_MS);
    expect(microphone.finish).not.toHaveBeenCalled();

    microphone.level(NOISE, pauseMs - endOfSpeechMs);
    expect(microphone.finish).toHaveBeenCalledOnce();
    expect(harness.controller.state).toMatchObject({ phase: "finalizing" });

    pauseMs = 500;
    harness.controller.mute();
    const resume = harness.controller.resume();
    const nextMic = new FakeMicrophone(harness.clock);
    harness.requests[1]!.grant(nextMic);
    await resume;

    nextMic.level(SPEECH, minSpeechMs + LEVEL_INTERVAL_MS);
    nextMic.level(NOISE, 500);
    expect(nextMic.finish).toHaveBeenCalledOnce();
  });
});
