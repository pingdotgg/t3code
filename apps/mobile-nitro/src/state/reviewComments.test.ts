import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type { EditQueuedRunInput } from "@t3tools/client-runtime/operations";
import type { ReviewCommentTarget } from "@t3tools/shared/reviewCommentFormat";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const saves = vi.hoisted(() => ({
  inputs: [] as EditQueuedRunInput[],
  settle: [] as Array<() => void>,
}));

let uuid = 0;
vi.mock("../platform/native.ts", () => ({
  randomUUID: () => `00000000-0000-4000-8000-${String(uuid++).padStart(12, "0")}`,
}));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("../i18n/messages.ts", () => ({ m: (message: unknown) => String(message) }));
vi.mock("./threads.ts", () => ({
  threadEnvironment: { snapshotAtom: () => Atom.make(null), editQueuedRun: {} },
  environmentThreadDetails: {
    statusAtom: () => Atom.make("ready"),
    quietThreadAtom: () => Atom.make(null),
  },
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: (
    _registry: unknown,
    _command: unknown,
    request: { readonly input: EditQueuedRunInput },
  ) => {
    saves.inputs.push(request.input);
    return new Promise((resolve) => {
      saves.settle.push(() => resolve(AsyncResult.success(undefined)));
    });
  },
}));

const { appAtomRegistry } = await import("./registry.ts");
const { addReviewComment, pendingReviewCommentsAtom, removeReviewComment, takeReviewComments } =
  await import("./reviewComments.ts");
const { beginQueuedRunEdit, endQueuedRunEdit, saveQueuedRunEdit } = await import("./threadRun.ts");

const target: ReviewCommentTarget = {
  sectionId: "git:working-tree",
  sectionTitle: "Working tree",
  filePath: "src/main.ts",
  startIndex: 0,
  endIndex: 0,
  lines: [
    {
      change: "add",
      oldLineNumber: null,
      newLineNumber: 7,
      oldPosition: 7,
      newPosition: 7,
      content: "const retryLimit = 4;",
    },
  ],
};

it.each([
  ["a closing tag", "Keep </review_comment> literal"],
  ["an unclosed three-backtick fence", "Try\n```ts\nconst a = 1;"],
])("keeps a note with %s and the quoted diff", (_, comment) => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make(comment) };

  expect(addReviewComment(ref, target, comment)).toBe("added");
  expect(appAtomRegistry.get(pendingReviewCommentsAtom(ref))[0]?.record).toMatchObject({
    text: comment,
    diff: "@@ -6,0 +7,1 @@\n+const retryLimit = 4;",
  });
});

it("stores oversized file quotes and notes within the draft limits", () => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("file-quote") };
  const filePath = `${"nested/".repeat(45)}large.ts`;
  const lines = ["const first = 1;", "x".repeat(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS + 1)];
  const fileTarget: ReviewCommentTarget = {
    sectionId: `file:${filePath}`,
    sectionTitle: "File comment",
    filePath,
    startIndex: 0,
    endIndex: 1,
    lines: lines.map((content, index) => ({
      change: "context",
      oldLineNumber: index + 1,
      newLineNumber: index + 1,
      oldPosition: index + 1,
      newPosition: index + 1,
      content,
    })),
  };
  const note = "n".repeat(COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS + 1);

  expect(addReviewComment(ref, fileTarget, "")).toBe("added");
  expect(addReviewComment(ref, fileTarget, note)).toBe("added");
  const records = appAtomRegistry.get(pendingReviewCommentsAtom(ref)).map((item) => item.record);
  expect(records).toMatchObject([
    { sectionTitle: "File excerpt", text: "" },
    { sectionTitle: "File comment", text: expect.stringMatching(/… truncated …$/) },
  ]);
  expect(records[0]!.sectionId).toBe(fileTarget.sectionId.slice(0, 255));
  expect(records[0]!.filePath).toBe(filePath);
  expect(records[0]!.diff).toHaveLength(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS);
  expect(records[0]!.diff).toMatch(/^const first = 1;\nx+\n… truncated …$/);
  expect(records[1]!.diff).toBe(records[0]!.diff);
  expect(records[1]!.text).toHaveLength(COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS);
});

it("keeps a quote added while editing a queued message on that edit", async () => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("queued-edit") };
  const pending = () => appAtomRegistry.get(pendingReviewCommentsAtom(ref));
  const open = (runId = "run") =>
    beginQueuedRunEdit(ref, {
      runId: RunId.make(runId),
      messageId: MessageId.make("message"),
      originalText: "Queued",
      existingAttachments: [],
      followsThreadSelection: true,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt" },
    });
  const save = async (text: string) => {
    const saving = saveQueuedRunEdit(ref, text, [], []);
    const held = pending();
    expect(addReviewComment(ref, target, "")).toBe("saving");
    for (const { record } of held) removeReviewComment(ref, record.contextId);
    expect(pending()).toEqual(held);
    saves.settle.pop()!();
    expect(await saving).toEqual({ failure: null, closed: true });
    return saves.inputs.pop()!;
  };

  addReviewComment(ref, target, "For the next prompt");
  const [draftComment] = pending();

  open();
  expect(pending()).toEqual([]);
  addReviewComment(ref, target, "Canceled");
  endQueuedRunEdit(ref);
  expect(pending()).toEqual([draftComment]);

  open();
  expect(await save("Reworded")).toMatchObject({ text: "Reworded", edit: { attachments: [] } });
  expect(saves.inputs).toEqual([]);

  open();
  addReviewComment(ref, target, "For the queued message");
  const [editComment] = pending();
  const saved = await save("Reworded");
  expect(saved.text).toBe(`Reworded\n\n${editComment!.reference}`);
  expect(saved.edit?.context?.records).toEqual([editComment!.record]);
  expect(pending()).toEqual([draftComment]);

  open();
  const superseded = saveQueuedRunEdit(ref, "Reworded", [], []);
  open("other-run");
  saves.settle.pop()!();
  expect(await superseded).toEqual({ failure: null, closed: false });
  endQueuedRunEdit(ref);
});

it("sends at most one message's worth of comments and keeps the rest pending", () => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("overflow") };
  const pending = () => appAtomRegistry.get(pendingReviewCommentsAtom(ref));
  for (let index = 0; index < COMPOSER_CONTEXT_MAX_RECORDS; index++) {
    addReviewComment(ref, target, "");
  }
  const failedSend = takeReviewComments(ref, "");
  addReviewComment(ref, target, "Added meanwhile");
  failedSend.restore();
  expect(pending()).toHaveLength(COMPOSER_CONTEXT_MAX_RECORDS + 1);

  const sent = takeReviewComments(ref, "");
  expect(sent.context?.records).toHaveLength(COMPOSER_CONTEXT_MAX_RECORDS);
  expect(pending().map((comment) => comment.record.text)).toEqual(["Added meanwhile"]);
});
