import { EnvironmentId, MessageId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "./registry.ts";

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "id",
  t3Platform: () => ({ readCacheFile: async () => undefined, writeCacheFile: async () => {} }),
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));

const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
const edit = {
  runId: RunId.make("run"),
  messageId: MessageId.make("message"),
  originalText: "Check this",
  existingAttachments: [],
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  followsThreadSelection: true,
};
const detail = (status: string) => ({ projection: { runs: [{ id: edit.runId, status }] } });
const thread = Atom.make(detail("queued")).pipe(Atom.keepAlive);

vi.mock("./threads.ts", () => ({
  environmentThreadDetails: {
    quietThreadAtom: () => thread,
    statusAtom: () => Atom.make("live"),
  },
  threadEnvironment: {
    snapshotAtom: () => Atom.make(null),
    editQueuedRun: { label: "edit", run: () => Effect.void },
  },
}));

const { beginQueuedRunEdit, saveQueuedRunEdit } = await import("./threadRun.ts");

it.each(["queued", "running"])("saves after upload with the run %s", async (status) => {
  appAtomRegistry.set(thread, detail("queued"));
  beginQueuedRunEdit(ref, edit);
  appAtomRegistry.set(thread, detail(status));
  const error = await saveQueuedRunEdit(ref, "Check the screenshot", [
    { type: "image", id: "image", name: "shot.png", mimeType: "image/png", sizeBytes: 1200 },
  ]);
  if (status === "queued") expect(error).toBeNull();
  else expect(error).toBeTruthy();
});
