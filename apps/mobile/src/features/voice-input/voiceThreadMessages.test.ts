import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import type { VoiceOutboxItem } from "./voiceOutbox";
import {
  newChatVoiceItem,
  threadVoiceStatus,
  voiceDeliveryNotice,
  voiceFailureDetail,
  voiceItemLabel,
  voiceItemWords,
  voiceProgressDisplay,
  voiceQueueItems,
  VOICE_MESSAGE_LABEL,
  voiceThreadStartOf,
  withoutVoicePlaceholder,
  withVoiceMessages,
} from "./voiceThreadMessages";

const item = (overrides: Partial<VoiceOutboxItem>): VoiceOutboxItem => ({
  id: "voice-1",
  ownerKey: "thread-key",
  threadId: "thread",
  mode: "send",
  submitDraft: false,
  prefixText: "",
  language: "de",
  sourceUri: null,
  phase: "processing",
  remoteStatus: "transcribing",
  queuePosition: null,
  error: null,
  createdAt: 1,
  ...overrides,
});

const heldMessage = {
  environmentId: "env",
  threadId: "thread",
  messageId: "message",
  draftKey: "thread-key",
  sendsAlone: false,
};
const held = { messageId: "message", awaitingVoiceId: "voice-1" } as QueuedThreadMessage;
const thread = (agentBusy: boolean) => ({
  environmentId: "env" as EnvironmentId,
  threadId: "thread" as ThreadId,
  threadKey: "thread-key",
  agentBusy,
});

describe("voice messages of a thread", () => {
  it("shows a recording the service delivers as a chat row with what was typed and heard", () => {
    const [row] = withVoiceMessages(
      [],
      [item({ prefixText: "typed", previewText: "gehoert" })],
      thread(false),
    );
    expect(row).toMatchObject({ text: "typed\n\ngehoert […]", awaitingVoiceId: "voice-1" });
  });

  it("moves transcribing messages from the chat to the queue while the agent works", () => {
    const items = [item({}), item({ id: "voice-2", mode: "draft", heldMessage })];
    const queued = [{ ...held, awaitingVoiceId: "voice-2" }];
    expect(withVoiceMessages(queued, items, thread(true))).toEqual([]);
    expect(voiceQueueItems(items, "thread-key", true).map(({ id }) => id)).toEqual([
      "voice-1",
      "voice-2",
    ]);
    expect(voiceQueueItems(items, "thread-key", false)).toEqual([]);
  });

  it("keeps a steering recording in the chat while the agent works, since it does not queue", () => {
    const items = [
      item({ steers: true }),
      item({ id: "voice-2", mode: "draft", heldMessage: { ...heldMessage, steers: true } }),
    ];
    const queued = [{ ...held, awaitingVoiceId: "voice-2" }];
    expect(voiceQueueItems(items, "thread-key", true)).toEqual([]);
    expect(
      withVoiceMessages(queued, items, thread(true)).map((row) => row.awaitingVoiceId),
    ).toEqual(["voice-2", "voice-1"]);
  });

  it("keeps a failed recording in the chat, where its retry cannot be missed", () => {
    const items = [item({ phase: "failed" })];
    expect(voiceQueueItems(items, "thread-key", true)).toEqual([]);
    expect(withVoiceMessages([], items, thread(true))).toHaveLength(1);
  });

  it("leaves a dictation that returns to the composer alone", () => {
    const items = [item({ mode: "draft" }), item({ id: "voice-2", phase: "recording" })];
    expect(withVoiceMessages([], items, thread(false))).toEqual([]);
    expect(voiceQueueItems(items, "thread-key", true)).toEqual([]);
  });

  it("tells the chat list whether a sent recording is still on the phone", () => {
    const status = (items: ReadonlyArray<VoiceOutboxItem>) =>
      threadVoiceStatus(items, "thread-key");
    expect(status([item({}), item({ id: "voice-2", phase: "uploading" })])).toBe("uploading");
    expect(status([item({}), item({ id: "voice-2", phase: "failed" })])).toBe("transcribing");
    expect(status([item({ phase: "failed" })])).toBe("failed");
    expect(status([item({ mode: "draft", phase: "uploading" })])).toBeNull();
    expect(status([item({ ownerKey: "other", phase: "uploading" })])).toBeNull();
  });

  it("keeps the phone busy until every sent recording no longer needs it", () => {
    expect(voiceDeliveryNotice([item({ phase: "uploading" })])?.text).toBe(
      "Uploading the recording",
    );
    // The service sends an uploaded recording on its own.
    expect(voiceDeliveryNotice([item({})])).toBeNull();
    expect(voiceDeliveryNotice([item({ mode: "draft", heldMessage })])?.title).toBe(
      "Sending voice message",
    );
    expect(voiceDeliveryNotice([item({ mode: "draft", phase: "uploading" })])).toBeNull();
  });
});

describe("a recording sent from a new chat", () => {
  const sent = (overrides: Partial<VoiceOutboxItem> = {}) =>
    item({
      ownerKey: "new-chat",
      threadId: null,
      mode: "draft",
      submitDraft: true,
      phase: "uploading",
      remoteStatus: null,
      ...overrides,
    });

  it("stands in for the chat until the chat holds it, failures included", () => {
    expect(newChatVoiceItem([sent()], "new-chat")?.id).toBe("voice-1");
    expect(newChatVoiceItem([sent({ phase: "failed", error: "Offline" })], "new-chat")?.id).toBe(
      "voice-1",
    );
    expect(newChatVoiceItem([sent({ heldMessage })], "new-chat")).toBeNull();
  });

  it("leaves dictations, recordings still running and other drafts alone", () => {
    expect(newChatVoiceItem([sent({ submitDraft: false })], "new-chat")).toBeNull();
    expect(newChatVoiceItem([sent({ phase: "recording" })], "new-chat")).toBeNull();
    expect(newChatVoiceItem([sent()], "other-chat")).toBeNull();
    expect(newChatVoiceItem([sent()], null)).toBeNull();
  });

  it("opens its chat with the live words, or the label when none came", () => {
    expect(voiceThreadStartOf({ id: "voice-1", previewText: "gehoert" })).toEqual({
      id: "voice-1",
      placeholder: "gehoert […]",
    });
    expect(voiceThreadStartOf({ id: "voice-1" }).placeholder).toBe("Voice message");
  });
});

describe("the progress of a recording", () => {
  const transcribing = (remainingSeconds: number) =>
    ({
      stage: "transcribing",
      fraction: 0.634,
      remainingSeconds,
      engine: "cloud",
      audioSeconds: 40,
    }) as const;

  it("runs one bar through the upload and then the transcription", () => {
    const uploading = voiceProgressDisplay(item({ phase: "uploading", remoteStatus: null }), {
      stage: "uploading",
      fraction: 0.42,
    });
    expect(uploading).toMatchObject({ percent: "42%", remaining: null, notice: null });
    const transcribed = voiceProgressDisplay(item({}), transcribing(5));
    expect(transcribed).toMatchObject({ percent: "63%", remaining: "5 s left", notice: null });
    expect(uploading.fraction).toBeGreaterThan(0);
    expect(transcribed.fraction).toBeGreaterThan(uploading.fraction ?? 1);
    expect(transcribed.fraction).toBeLessThan(1);
    expect(voiceProgressDisplay(item({}), transcribing(130)).remaining).toBe("3 min left");
    expect(voiceProgressDisplay(item({}), transcribing(0)).remaining).toBeNull();
  });

  it("holds the bar where the step starts while that step reports nothing", () => {
    const start = (
      it: Parameters<typeof item>[0],
      progress: Parameters<typeof voiceProgressDisplay>[1],
    ) => voiceProgressDisplay(item(it), progress);
    const uploadStart = start({ phase: "uploading", remoteStatus: null }, null);
    const transcriptionStart = start({ remoteStatus: "queued" }, transcribing(5));
    expect(uploadStart).toEqual({ fraction: 0, percent: null, remaining: null, notice: null });
    expect(start({}, null)).toEqual(transcriptionStart);
    // A late upload report never pulls a transcription back to the upload's share.
    expect(start({}, { stage: "uploading", fraction: 1 })).toEqual(transcriptionStart);
    expect(transcriptionStart.fraction).toBeGreaterThan(0);
    expect(start({ remoteStatus: "sending" }, null).fraction).toBe(1);
  });

  it("shows no bar once the recording settled", () => {
    const none = { fraction: null, percent: null, remaining: null, notice: null };
    expect(voiceProgressDisplay(item({ phase: "failed" }), transcribing(5))).toEqual(none);
    expect(voiceProgressDisplay(item({ phase: "no-speech" }), null)).toEqual(none);
  });

  it("says why nothing moves while the computer is out of reach", () => {
    expect(voiceProgressDisplay(item({}), { stage: "unreachable" })).toMatchObject({
      percent: null,
      remaining: null,
      notice: "No connection, trying again",
    });
  });

  it("says when a chat that would not take the message is tried again", () => {
    const sending = item({ phase: "processing", remoteStatus: "sending" });
    const notice = (retryInSeconds: number) =>
      voiceProgressDisplay(sending, { stage: "delivery-retry", retryInSeconds }).notice;
    expect(notice(40)).toBe("Chat not reachable, next try in 40 s");
    expect(notice(150)).toBe("Chat not reachable, next try in 3 min");
    expect(notice(0)).toBe("Chat not reachable, trying again");
  });
});

describe("the label of a failed recording", () => {
  it("puts the service's common failures in the user's words", () => {
    const failed = (error: string) => voiceItemLabel(item({ phase: "failed", error }));
    expect(failed("Too quiet or noisy to understand. Retry to transcribe it anyway.")).toBe(
      "Too quiet or noisy to understand. Retry to transcribe it anyway.",
    );
    expect(failed("every engine failed (cloud: cap; local: no model)")).toBe(
      "Your computer could not transcribe it. The audio is kept, retry later.",
    );
    expect(failed("Could not deliver to the chat: Error: exit 1")).toBe(
      "Transcribed, but not delivered to the chat. Retry, or copy the words.",
    );
    expect(failed("This phone could not queue the words: storage full")).toBe(
      "Transcribed, but not delivered to the chat. Retry, or copy the words.",
    );
    expect(failed("The recording could not be saved.")).toBe("The recording could not be saved.");
  });

  it("never shows the service's raw error as the label, only in the details", () => {
    const failed = item({ phase: "failed", error: "Error: aborted", errorFromService: true });
    const label = voiceItemLabel(failed);
    expect(label).toBe("Your computer could not transcribe it. The audio is kept, retry later.");
    expect(voiceFailureDetail(failed, label)).toBe("Error: aborted");
    const own = item({ phase: "failed", error: "The recording could not be saved." });
    expect(voiceFailureDetail(own, voiceItemLabel(own))).toBeNull();
  });
});

describe("voiceItemWords", () => {
  it("gives the typed text and the best words known, for copying", () => {
    expect(voiceItemWords(item({ prefixText: "Link: x", transcript: "hallo" }))).toBe(
      "Link: x\n\nhallo",
    );
    expect(voiceItemWords(item({ previewText: "hal " }))).toBe("hal");
    expect(voiceItemWords(item({}))).toBe("");
  });
});

describe("withoutVoicePlaceholder", () => {
  it("drops the stand-in label and keeps typed text and live words", () => {
    expect(withoutVoicePlaceholder(VOICE_MESSAGE_LABEL)).toBe("");
    expect(withoutVoicePlaceholder(`Typed first\n\n${VOICE_MESSAGE_LABEL}`)).toBe("Typed first");
    expect(withoutVoicePlaceholder("Hallo das ist […]")).toBe("Hallo das ist […]");
  });
});
