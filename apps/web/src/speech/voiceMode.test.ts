import type { ReadAloudState } from "@t3tools/client-runtime/read-aloud";
import type { VoiceModeState, VoiceModeThread } from "@t3tools/client-runtime/voice-mode";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  type ReadAloudSettings,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { createComposerVoiceMode } from "./voiceMode";

const THREAD: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment-a"),
  threadId: ThreadId.make("thread-1"),
};

const EMPTY: VoiceModeThread = { runs: [], messages: [], turnItems: [] };
const ANSWERED: VoiceModeThread = {
  runs: [{ id: RunId.make("run-1"), userMessageId: MessageId.make("user-1"), status: "completed" }],
  messages: [
    {
      id: MessageId.make("user-1"),
      role: "user",
      runId: RunId.make("run-1"),
      text: "Rerun it",
      streaming: false,
    },
    {
      id: MessageId.make("reply-1"),
      role: "assistant",
      runId: RunId.make("run-1"),
      text: "Done.",
      streaming: false,
    },
  ],
  turnItems: [],
};

/** Like the composer's dictation, it leaves the final transcript in the draft before reporting it. */
function microphone(composer: { draft: string }) {
  const transcripts = new Set<(transcript: { text: string; final: boolean }) => void>();
  return {
    release: vi.fn(),
    onInterrupted: () => () => {},
    onTranscript: (listener: (transcript: { text: string; final: boolean }) => void) => {
      transcripts.add(listener);
      return () => transcripts.delete(listener);
    },
    finish: vi.fn(),
    hear: (text: string, draft = text) => {
      composer.draft = draft;
      for (const listener of transcripts) listener({ text, final: true });
    },
  };
}

/** Voice Mode over a fake Read Aloud player and thread, sending through `submit`. */
function createHarness(submit: (text: string) => Promise<MessageId | undefined> | null) {
  const composer = { draft: "", approvalPending: false };
  let reading: ReadAloudState = { id: null, status: "idle" };
  const playerListeners = new Set<() => void>();
  let thread = EMPTY;
  const threadListeners = new Set<(thread: VoiceModeThread) => void>();
  const microphones: Array<ReturnType<typeof microphone>> = [];
  const waiters = new Set<{ readonly phase: string; readonly resolve: () => void }>();
  const player = {
    getSnapshot: () => reading,
    subscribe: (listener: () => void) => {
      playerListeners.add(listener);
      return () => {
        playerListeners.delete(listener);
      };
    },
    start: vi.fn(
      async (
        _id: string,
        _text: string,
        _settings: ReadAloudSettings,
        _from?: number,
        _fromWord?: boolean,
      ) => true,
    ),
    stop: vi.fn(),
  };
  const controller = createComposerVoiceMode(
    {
      openMicrophone: async () => {
        const next = microphone(composer);
        microphones.push(next);
        return next;
      },
      readComposer: (transcript) => ({
        rawAudio: false,
        hasContent: composer.draft.trim() !== transcript.trim(),
        approvalPending: composer.approvalPending,
      }),
      submit: (text) => {
        const sending = submit(text);
        if (sending) composer.draft = "";
        return sending;
      },
      onStateChange: (state: VoiceModeState) => {
        for (const waiter of waiters)
          if (waiter.phase === state.phase) {
            waiters.delete(waiter);
            waiter.resolve();
          }
      },
    },
    {
      player,
      readAloudSettings: () => ({
        ...DEFAULT_CLIENT_SETTINGS.readAloud,
        provider: "system",
        skipCodeBlocks: false,
      }),
      readThread: () => thread,
      watchThread: (_session, listener) => {
        threadListeners.add(listener);
        listener(thread);
        return () => threadListeners.delete(listener);
      },
    },
  );
  return {
    controller,
    composer,
    microphones,
    player,
    setReading(next: ReadAloudState) {
      reading = next;
      for (const listener of playerListeners) listener();
    },
    setThread(next: VoiceModeThread) {
      thread = next;
      for (const listener of threadListeners) listener(next);
    },
    /** Settles once the controller reaches `phase`. */
    until: (phase: VoiceModeState["phase"]) =>
      new Promise<void>((resolve) => {
        if (controller.state.phase === phase) resolve();
        else waiters.add({ phase, resolve });
      }),
  };
}

it.each([
  ["the composer declines it", null, "send-blocked"],
  ["the thread's acceptance is unknown", undefined, "send-uncertain"],
] as const)("pauses with the transcript kept when %s", async (_, sent, reason) => {
  const harness = createHarness(() => (sent === null ? null : Promise.resolve(sent)));
  await harness.controller.start(THREAD);
  harness.controller.finish();
  harness.microphones[0]!.hear("Rerun it");
  await harness.until("paused");
  expect(harness.controller.state).toMatchObject({ reason, transcript: "Rerun it" });
  expect(harness.player.start).not.toHaveBeenCalled();
});

it("reads the reply to the message id the composer sent, under that reply's Read Aloud id", async () => {
  const harness = createHarness(() => Promise.resolve(MessageId.make("user-1")));
  await harness.controller.start(THREAD);
  harness.controller.finish();
  harness.microphones[0]!.hear("Rerun it");
  await harness.until("waiting");
  harness.setThread(ANSWERED);
  await harness.until("listening");
  expect(harness.microphones).toHaveLength(2);
  expect(harness.player.start).toHaveBeenCalledExactlyOnceWith(
    "environment-a:thread-1:reply-1",
    "Done.",
    expect.anything(),
  );
});

const streamingAnswer = (text: string): VoiceModeThread => ({
  runs: [{ id: RunId.make("run-1"), userMessageId: MessageId.make("user-1"), status: "running" }],
  messages: [
    ANSWERED.messages[0]!,
    {
      id: MessageId.make("reply-1"),
      role: "assistant",
      runId: RunId.make("run-1"),
      text,
      streaming: true,
    },
  ],
  turnItems: [
    { type: "assistant_message", messageId: MessageId.make("reply-1"), phase: "final_answer" },
  ],
});

it("reads a streaming answer on from where it stopped, and pauses when its reading is stopped elsewhere", async () => {
  const harness = createHarness(() => Promise.resolve(MessageId.make("user-1")));
  const readings: Array<PromiseWithResolvers<boolean>> = [];
  let started = Promise.withResolvers<void>();
  harness.player.start.mockImplementation(() => {
    readings.push(Promise.withResolvers<boolean>());
    started.resolve();
    return readings.at(-1)!.promise;
  });
  await harness.controller.start(THREAD);
  harness.controller.finish();
  harness.microphones[0]!.hear("Rerun it");
  await harness.until("waiting");

  harness.setThread(streamingAnswer("Done. Then the lint"));
  expect(harness.player.start).toHaveBeenCalledExactlyOnceWith(
    "environment-a:thread-1:reply-1",
    "Done.",
    expect.objectContaining({ provider: "system", skipCodeBlocks: true }),
  );
  harness.setThread(streamingAnswer("Done. Then the lint passed. Next"));
  started = Promise.withResolvers<void>();
  readings[0]!.resolve(true);
  await started.promise;
  expect(harness.player.start).toHaveBeenLastCalledWith(
    "environment-a:thread-1:reply-1",
    "Done. Then the lint passed.",
    expect.objectContaining({ skipCodeBlocks: true }),
    "Done. ".length,
    true,
  );

  // The reply's own Read aloud button stopped it.
  readings[1]!.resolve(false);
  await harness.until("paused");
  expect(harness.controller.state).toMatchObject({ reason: "reading-stopped" });
  harness.setThread(streamingAnswer("Done. Then the lint passed. Next the tests."));
  expect(harness.player.start).toHaveBeenCalledTimes(2);
  expect(harness.microphones).toHaveLength(1);
});

it("never listens over another reading, before capture, during it, or after its own reply", async () => {
  const harness = createHarness(() => Promise.resolve(MessageId.make("user-1")));
  harness.setReading({ id: "other", status: "playing" });
  await harness.controller.start(THREAD);
  expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "read-aloud-busy" });
  expect(harness.microphones).toHaveLength(0);

  harness.setReading({ id: null, status: "idle" });
  await harness.controller.resume();
  expect(harness.controller.state).toMatchObject({ phase: "listening" });
  harness.setReading({ id: "other", status: "loading" });
  expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "read-aloud-busy" });
  expect(harness.microphones[0]!.release).toHaveBeenCalledOnce();

  harness.setReading({ id: null, status: "idle" });
  await harness.controller.resume();
  harness.player.start.mockImplementationOnce(async () => {
    harness.setReading({ id: "other", status: "loading" });
    return false;
  });
  harness.controller.finish();
  harness.microphones[1]!.hear("Rerun it");
  await harness.until("waiting");
  harness.setThread(ANSWERED);
  await harness.until("paused");
  expect(harness.controller.state).toMatchObject({ reason: "read-aloud-busy" });
  expect(harness.microphones).toHaveLength(2);
});

const BUSY: VoiceModeThread = {
  ...EMPTY,
  runs: [{ id: RunId.make("run-9"), userMessageId: MessageId.make("user-9"), status: "running" }],
};

it.each([
  [
    "an approval started waiting",
    (harness: ReturnType<typeof createHarness>) => {
      harness.composer.approvalPending = true;
    },
    "approval-pending",
  ],
  [
    "another client started a run",
    (harness: ReturnType<typeof createHarness>) => harness.setThread(BUSY),
    "thread-busy",
  ],
] as const)(
  "never sends the transcript when %s while the person spoke",
  async (_, change, reason) => {
    const submit = vi.fn(() => Promise.resolve(MessageId.make("user-1")));
    const harness = createHarness(submit);
    await harness.controller.start(THREAD);
    expect(harness.controller.state.phase).toBe("listening");
    change(harness);
    harness.controller.finish();
    harness.microphones[0]!.hear("Rerun it");
    expect(harness.controller.state).toMatchObject({
      phase: "paused",
      reason,
      transcript: "Rerun it",
    });
    expect(submit).not.toHaveBeenCalled();
    expect(harness.composer.draft).toBe("Rerun it");
  },
);

it("never sends a transcript dictated beside text the person typed", async () => {
  const submit = vi.fn(() => Promise.resolve(MessageId.make("user-1")));
  const harness = createHarness(submit);
  await harness.controller.start(THREAD);
  harness.controller.finish();
  harness.microphones[0]!.hear("Rerun it");
  expect(submit).toHaveBeenCalledOnce();

  await harness.until("waiting");
  harness.setThread(ANSWERED);
  await harness.until("listening");
  harness.controller.finish();
  harness.microphones[1]!.hear("Now the lint", "Typed first. Now the lint");
  expect(harness.controller.state).toMatchObject({
    phase: "paused",
    reason: "draft-in-use",
    transcript: "Now the lint",
  });
  expect(submit).toHaveBeenCalledOnce();
});
