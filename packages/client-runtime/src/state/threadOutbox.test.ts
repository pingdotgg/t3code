import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { deleteQueuedThreadCreation } from "./threadOutbox.ts";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");

function deleteQueued(lookup: AsyncResult.AsyncResult<Record<string, unknown>, Error>) {
  const steps: string[] = [];
  const deletion = deleteQueuedThreadCreation({
    registry: AtomRegistry.make(),
    threadLinkMetadata: () => Atom.make(lookup),
    environmentId,
    threadId,
    deleteOnServer: async () => {
      steps.push("server");
    },
    removeLocally: async () => {
      steps.push("local");
    },
  });
  return { steps, deletion };
}

describe("deleteQueuedThreadCreation", () => {
  it("only drops the queued creation when the server never got the thread", async () => {
    const { steps, deletion } = deleteQueued(AsyncResult.success({}));
    await deletion;
    expect(steps).toEqual(["local"]);
  });

  it("deletes a thread an earlier send created before dropping the creation", async () => {
    const { steps, deletion } = deleteQueued(AsyncResult.success({ [threadId]: {} }));
    await deletion;
    expect(steps).toEqual(["server", "local"]);
  });

  it("keeps the creation queued when the server cannot be asked", async () => {
    const { steps, deletion } = deleteQueued(AsyncResult.fail(new Error("offline")));
    await expect(deletion).rejects.toThrow("offline");
    expect(steps).toEqual([]);
  });
});
