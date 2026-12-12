import type { EditQueuedRunInput } from "@t3tools/client-runtime/operations";
import {
  formatComposerContextReference,
  projectComposerContextForProvider,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { EnvironmentId, MessageId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

let prompt = "";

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
    editQueuedRun: {
      label: "edit",
      run: (_registry: unknown, { input }: { input: EditQueuedRunInput }) =>
        Effect.sync(() => {
          prompt = projectComposerContextForProvider({
            text: input.text,
            records: input.edit?.context?.records ?? [],
          });
        }),
    },
  },
}));

const { beginQueuedRunEdit, saveQueuedRunEdit } = await import("./threadRun.ts");
const { addComposerDraftRecord, composerDraftContext, setComposerDraftText } =
  await import("./composerDrafts.ts");

it("keeps a thread mentioned while editing a plain queued message", async () => {
  beginQueuedRunEdit(ref, edit);
  const key = "env:thread";
  const record = threadContextRecord({ ...ref, threadId: ThreadId.make("other") }, "Earlier work");
  const text = `${edit.originalText} ${formatComposerContextReference(record)}`;
  addComposerDraftRecord(key, record);
  setComposerDraftText(key, text);
  const records = composerDraftContext(key, text);
  const expected = projectComposerContextForProvider({ text, records });
  expect(expected).toContain("threadId: other");

  expect(await saveQueuedRunEdit(ref, text, [])).toBeNull();
  expect(prompt).toContain("Earlier work");
  expect(prompt).toContain("threadId: other");
});
