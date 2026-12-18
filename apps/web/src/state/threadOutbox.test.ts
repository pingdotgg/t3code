import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  clearWebThreadOutboxEnvironment,
  createMemoryWebOutboxStorage,
  enqueueWebOutboxMessage,
  hasWebOutboxBacklog,
  holdWebOutboxMessage,
  loadWebThreadOutbox,
  readWebOutboxBlob,
  removeWebOutboxMessage,
  resetWebThreadOutboxForTest,
  retryWebOutboxMessage,
  saveEditedWebOutboxMessage,
  updateWebOutboxMessage,
  webOutboxFailedCountForEnvironmentAtom,
  webOutboxForThreadAtom,
  webOutboxHeldIdsAtom,
  webOutboxPendingCountForEnvironmentAtom,
  type WebQueuedThreadMessageDraftInput,
} from "./threadOutbox";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const THREAD_1 = ThreadId.make("thread-1");

function makeDraft(
  overrides: Partial<WebQueuedThreadMessageDraftInput> = {},
): WebQueuedThreadMessageDraftInput {
  return {
    environmentId: ENV_A,
    threadId: THREAD_1,
    messageId: MessageId.make("msg-1"),
    commandId: CommandId.make("cmd-1"),
    text: "hello offline",
    draftText: "hello offline",
    attachments: [],
    modelSelection: {
      instanceId: ProviderInstanceId.make("prov-1"),
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    titleSeed: "hello offline",
    createdAt: "2026-12-18T10:00:00.000Z",
    ...overrides,
  };
}

describe("web threadOutbox", () => {
  beforeEach(() => {
    resetWebThreadOutboxForTest(createMemoryWebOutboxStorage());
  });

  it("enqueues in FIFO append order even if device clock moves backward", async () => {
    await enqueueWebOutboxMessage(
      makeDraft({
        messageId: MessageId.make("msg-first"),
        text: "first",
        draftText: "first",
        createdAt: "2026-12-18T10:01:00.000Z",
      }),
    );
    await enqueueWebOutboxMessage(
      makeDraft({
        messageId: MessageId.make("msg-second"),
        text: "second",
        draftText: "second",
        createdAt: "2026-12-18T10:00:00.000Z",
      }),
    );

    const queued = appAtomRegistry.get(webOutboxForThreadAtom(`${ENV_A}:${THREAD_1}`));
    expect(queued.map((entry) => entry.messageId)).toEqual(["msg-first", "msg-second"]);
    expect(hasWebOutboxBacklog(ENV_A, THREAD_1)).toBe(true);
  });

  it("persists attachment blobs and deletes them on remove", async () => {
    const blob = new Blob(["image-bytes"], { type: "image/png" });
    const queued = await enqueueWebOutboxMessage(
      makeDraft({
        attachments: [
          {
            id: "att-1",
            type: "image",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: blob.size,
            blob,
          },
        ],
      }),
    );
    const blobKey = queued.attachments[0]?.blobKey;
    expect(blobKey).toBe("msg-1:att-1");
    expect(await readWebOutboxBlob(blobKey!)).not.toBeNull();

    await removeWebOutboxMessage(MessageId.make("msg-1"));
    expect(await readWebOutboxBlob(blobKey!)).toBeNull();
    expect(hasWebOutboxBacklog(ENV_A, THREAD_1)).toBe(false);
  });

  it("rotates commandId on retry and supports hold/release during edit", async () => {
    await enqueueWebOutboxMessage(makeDraft());
    await updateWebOutboxMessage(MessageId.make("msg-1"), (current) => ({
      ...current,
      status: "failed",
      failureReason: "Rejected",
    }));

    const release = holdWebOutboxMessage(MessageId.make("msg-1"));
    expect(appAtomRegistry.get(webOutboxHeldIdsAtom)[MessageId.make("msg-1")]).toBe(true);
    release();
    expect(appAtomRegistry.get(webOutboxHeldIdsAtom)[MessageId.make("msg-1")]).toBeUndefined();

    const retried = await retryWebOutboxMessage(MessageId.make("msg-1"));
    expect(retried?.status).toBe("queued");
    expect(retried?.failureReason).toBeUndefined();
    expect(retried?.commandId).not.toBe("cmd-1");
  });

  it("resets stale sending entries to queued on load and clears only target environment", async () => {
    const storage = createMemoryWebOutboxStorage();
    resetWebThreadOutboxForTest(storage);
    await enqueueWebOutboxMessage(
      makeDraft({ environmentId: ENV_A, messageId: MessageId.make("m-a") }),
    );
    await enqueueWebOutboxMessage(
      makeDraft({ environmentId: ENV_B, messageId: MessageId.make("m-b") }),
    );
    await updateWebOutboxMessage(MessageId.make("m-a"), (current) => ({
      ...current,
      status: "sending",
    }));

    // Simulate reload against the same backing storage.
    resetWebThreadOutboxForTest(storage);
    await loadWebThreadOutbox();
    expect(appAtomRegistry.get(webOutboxForThreadAtom(`${ENV_A}:${THREAD_1}`))[0]?.status).toBe(
      "queued",
    );

    await clearWebThreadOutboxEnvironment(ENV_A);
    expect(hasWebOutboxBacklog(ENV_A, THREAD_1)).toBe(false);
    expect(hasWebOutboxBacklog(ENV_B, THREAD_1)).toBe(true);
  });

  it("tracks pending vs failed environment counts and rejects edits to sending rows", async () => {
    await enqueueWebOutboxMessage(makeDraft({ messageId: MessageId.make("m1") }));
    expect(appAtomRegistry.get(webOutboxPendingCountForEnvironmentAtom(ENV_A))).toBe(1);
    expect(appAtomRegistry.get(webOutboxFailedCountForEnvironmentAtom(ENV_A))).toBe(0);

    const edited = await saveEditedWebOutboxMessage(MessageId.make("m1"), {
      text: "updated",
      draftText: "updated",
    });
    expect(edited._tag).toBe("saved");

    await updateWebOutboxMessage(MessageId.make("m1"), (current) => ({
      ...current,
      status: "sending",
    }));
    const conflict = await saveEditedWebOutboxMessage(MessageId.make("m1"), {
      text: "too late",
      draftText: "too late",
    });
    expect(conflict._tag).toBe("sending");

    await updateWebOutboxMessage(MessageId.make("m1"), (current) => ({
      ...current,
      status: "failed",
      failureReason: "rejected",
    }));
    expect(appAtomRegistry.get(webOutboxPendingCountForEnvironmentAtom(ENV_A))).toBe(0);
    expect(appAtomRegistry.get(webOutboxFailedCountForEnvironmentAtom(ENV_A))).toBe(1);
  });
});
