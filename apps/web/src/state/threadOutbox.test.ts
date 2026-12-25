import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  clearWebThreadOutboxEnvironment,
  createMemoryWebOutboxStorage,
  enqueueWebOutboxMessage,
  hasWebOutboxBacklog,
  loadWebThreadOutbox,
  readWebOutboxBlob,
  removeWebOutboxMessage,
  resetWebThreadOutboxForTest,
  updateWebOutboxMessage,
  webOutboxForThreadAtom,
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
});
