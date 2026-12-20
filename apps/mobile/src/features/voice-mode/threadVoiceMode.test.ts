import { createReadAloudController } from "@t3tools/client-runtime/read-aloud";
import type {
  VoiceModeBlocker,
  VoiceModeMicrophone,
  VoiceModeState,
  VoiceModeThread,
} from "@t3tools/client-runtime/voice-mode";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  type ReadAloudSettings,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createThreadVoiceMode, suspendForAppState } from "./threadVoiceMode";

const THREAD: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment-a"),
  threadId: ThreadId.make("thread-1"),
};
const REPLY_ID = "environment-a:thread-1:reply-1";
const ANSWER = "It passes now.\n\n```sh\npnpm test\n```\n\nThe login redirect works again.";

const EMPTY: VoiceModeThread = { runs: [], messages: [], turnItems: [] };
const answered = (text: string, streaming = false): VoiceModeThread => ({
  runs: [
    {
      id: RunId.make("run-1"),
      userMessageId: MessageId.make("user-1"),
      status: streaming ? "running" : "completed",
    },
  ],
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
      text,
      streaming,
    },
  ],
  turnItems: [
    { type: "assistant_message", messageId: MessageId.make("reply-1"), phase: "final_answer" },
  ],
});

/** Like mobile dictation, it commits the final transcript into the draft before reporting it. */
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
    hear: (text: string) => {
      composer.draft = text;
      for (const listener of transcripts) listener({ text, final: true });
    },
  } satisfies VoiceModeMicrophone & { hear(text: string): void };
}

function createHarness(
  submit: (text: string) => Promise<MessageId | null | undefined> = async () =>
    MessageId.make("user-1"),
) {
  const composer = { draft: "", rawAudio: false, connected: true, attachments: 0 };
  const requests = { approvals: [] as unknown[], userInputs: [] as unknown[] };
  const speech: Array<{ readonly finish: () => void; readonly text: string }> = [];
  const player = createReadAloudController(async (text) => {
    const done = Promise.withResolvers<void>();
    speech.push({ finish: done.resolve, text });
    return {
      play: async () => {},
      pause: () => {},
      stop: () => done.resolve(),
      finished: done.promise,
    };
  });
  const start = vi.spyOn(player, "start");
  let thread = EMPTY;
  const threadListeners = new Set<(thread: VoiceModeThread) => void>();
  const microphones: Array<ReturnType<typeof microphone>> = [];
  const waiters = new Set<{ readonly phase: string; readonly resolve: () => void }>();
  const send = vi.fn(async (text: string) => {
    const sent = await submit(text);
    if (sent) composer.draft = "";
    return sent;
  });
  let settings: ReadAloudSettings = { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "system" };
  const controller = createThreadVoiceMode(
    {
      openMicrophone: async () => {
        const next = microphone(composer);
        microphones.push(next);
        return next;
      },
      readComposer: (transcript) => ({
        rawAudio: composer.rawAudio,
        connected: composer.connected,
        hasContent: composer.draft.trim() !== transcript.trim() || composer.attachments > 0,
      }),
      submit: send,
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
      readAloudSettings: () => settings,
      readThread: () => thread,
      readRequests: () => requests,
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
    requests,
    microphones,
    player,
    start,
    send,
    speech,
    turnOffReadAloud: () => {
      settings = { ...settings, provider: "off" };
    },
    setThread(next: VoiceModeThread) {
      thread = next;
      for (const listener of threadListeners) listener(next);
    },
    until: (phase: VoiceModeState["phase"]) =>
      new Promise<void>((resolve) => {
        if (controller.state.phase === phase) resolve();
        else waiters.add({ phase, resolve });
      }),
  };
}

type Harness = ReturnType<typeof createHarness>;

async function say(harness: Harness, text: string) {
  await harness.controller.start(THREAD);
  harness.controller.finish();
  harness.microphones.at(-1)!.hear(text);
}

describe("mobile Voice Mode in a thread", () => {
  it.each<[string, (harness: Harness) => void, VoiceModeBlocker]>([
    ["raw audio is on", (h) => (h.composer.rawAudio = true), "unsupported"],
    ["the environment is disconnected", (h) => (h.composer.connected = false), "disconnected"],
    ["an approval waits", (h) => h.requests.approvals.push({}), "approval-pending"],
    ["a question waits", (h) => h.requests.userInputs.push({}), "question-pending"],
    ["the draft holds text", (h) => (h.composer.draft = "typed"), "draft-in-use"],
    ["the draft holds an attachment", (h) => (h.composer.attachments = 1), "draft-in-use"],
    [
      "the thread is busy",
      (h) => h.setThread({ ...answered("", true), messages: [] }),
      "thread-busy",
    ],
  ])("never opens the microphone when %s", async (_, arrange, reason) => {
    const harness = createHarness();
    arrange(harness);
    await harness.controller.start(THREAD);
    expect(harness.controller.state).toMatchObject({ phase: "paused", reason });
    expect(harness.microphones).toHaveLength(0);
  });

  it("releases the microphone if manual playback starts during preparation", async () => {
    const harness = createHarness();
    const opening = harness.controller.start(THREAD);
    void harness.player.start("other", "Another reply.", {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "system",
    });
    await opening;
    expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "read-aloud-busy" });
    expect(harness.microphones[0]!.release).toHaveBeenCalledOnce();
    harness.player.stop();
  });

  it("never opens the microphone over another reading", async () => {
    const harness = createHarness();
    void harness.player.start("other", "Another reply.", {
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "system",
    });
    await vi.waitUntil(() => harness.player.getSnapshot().status === "playing");
    await harness.controller.start(THREAD);
    expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "read-aloud-busy" });
    expect(harness.microphones).toHaveLength(0);
  });

  it.each<[string, (harness: Harness) => void, VoiceModeBlocker]>([
    ["an approval arrived", (h) => h.requests.approvals.push({}), "approval-pending"],
    ["the connection dropped", (h) => (h.composer.connected = false), "disconnected"],
  ])("keeps the transcript unsent when %s while the person spoke", async (_, arrange, reason) => {
    const harness = createHarness();
    await harness.controller.start(THREAD);
    harness.controller.finish();
    arrange(harness);
    harness.microphones[0]!.hear("Rerun it");
    expect(harness.controller.state).toMatchObject({
      phase: "paused",
      reason,
      transcript: "Rerun it",
    });
    expect(harness.send).not.toHaveBeenCalled();
  });

  it("never sends a spoken slash command", async () => {
    const harness = createHarness();
    await say(harness, "/fork the thread");
    await harness.until("paused");
    expect(harness.controller.state).toMatchObject({ reason: "send-blocked" });
    expect(harness.send).not.toHaveBeenCalled();
  });

  it.each([
    ["declined", null, "send-blocked"],
    ["of unknown delivery", undefined, "send-uncertain"],
  ] as const)("pauses with the transcript kept when the send was %s", async (_, result, reason) => {
    const harness = createHarness(async () => result);
    await say(harness, "Rerun it");
    await harness.until("paused");
    expect(harness.controller.state).toMatchObject({ reason, transcript: "Rerun it" });
    harness.setThread(answered(ANSWER));
    expect(harness.start).not.toHaveBeenCalled();
  });

  it("reads its exact reply as it settles, from each new sentence, without code, then listens", async () => {
    const harness = createHarness();
    await say(harness, "Rerun it");
    await harness.until("waiting");
    expect(harness.send).toHaveBeenCalledWith("Rerun it");

    const first = "It passes now.\n\n";
    harness.setThread(answered(`${first}\`\`\`sh\npnpm test\n\`\`\`\n\nThe login`, true));
    await harness.until("speaking");
    expect(harness.start).toHaveBeenLastCalledWith(
      REPLY_ID,
      "It passes now.",
      expect.objectContaining({ skipCodeBlocks: true }),
    );
    harness.speech.at(-1)!.finish();

    harness.setThread(answered(ANSWER));
    await vi.waitUntil(() => harness.start.mock.calls.length === 2);
    expect(harness.start).toHaveBeenLastCalledWith(
      REPLY_ID,
      ANSWER,
      expect.objectContaining({ skipCodeBlocks: true }),
      ANSWER.indexOf("The login"),
      true,
    );
    expect(harness.speech.at(-1)!.text).toBe("The login redirect works again.");
    harness.speech.at(-1)!.finish();
    await harness.until("listening");
    expect(harness.microphones).toHaveLength(2);
  });

  it("stops its reading and waits for the person when a call or the player paused it", async () => {
    const harness = createHarness();
    await say(harness, "Rerun it");
    harness.setThread(answered(ANSWER));
    await harness.until("speaking");
    await vi.waitUntil(() => harness.player.getSnapshot().status === "playing");

    harness.player.pause();
    await harness.until("paused");
    expect(harness.controller.state).toMatchObject({ reason: "reading-stopped" });
    expect(harness.player.getSnapshot()).toEqual({ id: null, status: "idle" });
    expect(harness.microphones).toHaveLength(1);
  });

  it("pauses when the app goes to the background, and listens again only when resumed", async () => {
    const harness = createHarness();
    await harness.controller.start(THREAD);
    suspendForAppState(harness.controller, "inactive");
    expect(harness.controller.state.phase).toBe("paused");
    suspendForAppState(harness.controller, "background");
    expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "backgrounded" });
    expect(harness.microphones[0]!.release).toHaveBeenCalled();
    suspendForAppState(harness.controller, "active");
    expect(harness.controller.state.phase).toBe("paused");
    await harness.controller.resume();
    expect(harness.controller.state.phase).toBe("listening");
  });

  it("requires explicit resume when backgrounded during startup", () => {
    const harness = createHarness();
    void harness.controller.start(THREAD);
    expect(harness.controller.state.phase).toBe("starting");
    suspendForAppState(harness.controller, "background");
    expect(harness.controller.state.phase).toBe("paused");
  });

  it("stops reading the reply when the app goes to the background", async () => {
    const harness = createHarness();
    await say(harness, "Rerun it");
    harness.setThread(answered(ANSWER));
    await harness.until("speaking");
    suspendForAppState(harness.controller, "background");
    expect(harness.controller.state).toMatchObject({ phase: "paused", reason: "backgrounded" });
    await vi.waitUntil(() => harness.player.getSnapshot().status === "idle");
  });

  it("pauses when Read aloud was turned off before the reply", async () => {
    const harness = createHarness();
    await say(harness, "Rerun it");
    await harness.until("waiting");
    harness.turnOffReadAloud();
    harness.setThread(answered(ANSWER));
    await harness.until("paused");
    expect(harness.controller.state).toMatchObject({ reason: "playback-failed" });
    expect(harness.microphones).toHaveLength(1);
  });
});
