import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { discardLocalThread } from "./discard-local-thread";

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const thread = { environmentId, id: threadId };

const creation = (overrides: Partial<QueuedThreadMessage> = {}) =>
  ({
    environmentId,
    threadId,
    messageId: "message-1",
    text: "Voice message",
    attachments: [],
    creation: { projectId: "project-1" },
    createdAt: "2026-11-29T22:00:00.000Z",
    ...overrides,
  }) as unknown as QueuedThreadMessage;

function dependencies(input: {
  readonly serverThreads?: ReadonlyArray<EnvironmentThreadShell>;
  readonly queue?: ReadonlyArray<QueuedThreadMessage>;
  readonly removes?: boolean;
}) {
  return {
    serverThreads: () => input.serverThreads ?? [],
    queuedMessages: () =>
      input.queue ? { [threadKey({ environmentId, threadId })]: input.queue } : {},
    removeMessage: vi.fn(async () => input.removes ?? true),
    discardVoice: vi.fn(async () => {}),
  };
}

/** Unit: deleting a chat that exists only in the phone's outbox. */
describe("discardLocalThread", () => {
  it("removes a stuck voice chat from the outbox together with its recording", async () => {
    const message = creation({ awaitingVoiceId: "voice-1" });
    const deps = dependencies({ queue: [message] });
    await expect(discardLocalThread(thread, deps)).resolves.toBe(true);
    expect(deps.removeMessage).toHaveBeenCalledWith(message);
    expect(deps.discardVoice).toHaveBeenCalledWith("voice-1");
  });

  it("leaves a thread the server knows to the server", async () => {
    const deps = dependencies({
      serverThreads: [thread as unknown as EnvironmentThreadShell],
      queue: [creation()],
    });
    await expect(discardLocalThread(thread, deps)).resolves.toBeNull();
    expect(deps.removeMessage).not.toHaveBeenCalled();
  });

  it("leaves a thread without a queued creation to the server", async () => {
    const deps = dependencies({ queue: [creation({ creation: undefined })] });
    await expect(discardLocalThread(thread, deps)).resolves.toBeNull();
    await expect(discardLocalThread(thread, dependencies({}))).resolves.toBeNull();
  });

  it("reports a message the outbox kept and keeps its recording", async () => {
    const deps = dependencies({
      queue: [creation({ awaitingVoiceId: "voice-1" })],
      removes: false,
    });
    await expect(discardLocalThread(thread, deps)).resolves.toBe(false);
    expect(deps.discardVoice).not.toHaveBeenCalled();
  });
});
