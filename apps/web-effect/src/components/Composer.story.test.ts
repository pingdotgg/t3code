import { ChatAttachmentId, ProjectId, ProviderInstanceId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import {
  ComposerEvents,
  ComposerMessage,
  ComposerNoDeps,
  promptEditorRecords,
} from "./Composer.ts";
import { DismissedProviderStatuses } from "./composer/composerState.ts";
import { DraftReviewComments } from "./composer/reviewComments.ts";
import type { ProviderStatusNotice, StoredDraft } from "../domain/composer/composerSchemas.ts";
import {
  attachmentContextId,
  attachmentContextRecords,
  attachmentReference,
} from "../domain/composer/composerLogic.ts";
import type { PendingQuestion } from "../model.ts";

const props = {
  threadId: ThreadId.make("thread-1"),
  environmentId: memoryEnvironmentId,
  cwd: "/workspace/codething-mvp",
  isRunning: false,
  isSending: false,
  provider: ProviderInstanceId.make("codex"),
  model: "gpt-5",
  interactionMode: "default",
  modelOptions: [],
  sendsDirectly: true,
  projectId: ProjectId.make("proj-1"),
} as const;

const notice: ProviderStatusNotice = {
  key: "local:codex:unauthenticated",
  instanceId: ProviderInstanceId.make("codex"),
  providerName: "Codex",
  kind: "unauthenticated",
  version: "1.0.0",
  variant: "warning",
  status: "unauthenticated",
  message: "Sign in to Codex",
  hasSetup: false,
};

it.effect("dismissing a provider notice writes the session's dismissals, not module state", () =>
  Effect.gen(function* () {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DismissedProviderStatuses, ["local:claude:broken"]);
    // The draft load `init` starts, and the composer's data, are not what this covers.
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.send(ComposerMessage.ReceivedProviderStatus({ notice })).send(
      ComposerMessage.DismissedProviderStatus({ key: notice.key }),
    );
    const set = s.current.pending.find(
      (pending) => pending.command.name === "DismissedProviderStatuses.set",
    );
    assert.deepStrictEqual(set?.command.args, { value: ["local:claude:broken", notice.key] });

    // The dismissals live in the shared Atom, so a new composer has no copy of its own to drift.
    const next = Story.start(ComposerNoDeps, props).shared(DraftReviewComments, []);
    assert.notProperty(next.current.model, "dismissedProviderStatus");
  }),
);

it.effect("a parent's ask edits the draft once and is acknowledged by its seq", () =>
  Effect.gen(function* () {
    const s = Story.start(ComposerNoDeps, props).shared(DraftReviewComments, []);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.send(ComposerMessage.ReceivedInsert({ seq: 3, text: "Review this" }));
    assert.strictEqual(s.current.model.draft, "Review this");
    // The parent clears its ask on this, so a remounted composer has nothing to insert again.
    s.emitted(ComposerEvents.HandledRequest({ seq: 3 }));
  }),
);

it.effect("a rewound file's chip shows its upload, not an unavailable context", () =>
  Effect.gen(function* () {
    const s = Story.start(ComposerNoDeps, props).shared(DraftReviewComments, []);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    const sent = {
      type: "file" as const,
      id: ChatAttachmentId.make("att-sent"),
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
    };
    const contextId = attachmentContextId(sent);
    s.send(
      ComposerMessage.ReceivedInsert({
        seq: 1,
        text: `Read ${attachmentReference(sent)}`,
        restore: [
          {
            file: new File(["hello"], "notes.txt", { type: "text/plain" }),
            replaces: [contextId],
          },
        ],
      }),
    );
    s.emitted(ComposerEvents.HandledRequest({ seq: 1 }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    const chip = () =>
      promptEditorRecords(s.current.model, undefined).find(
        (record) => record.contextId === contextId,
      );
    assert.deepInclude(chip(), { title: "notes.txt", upload: "uploading" });
    s.send(
      ComposerMessage.FailedUploadFile({
        message: "Network down",
        pendingId: s.current.model.pending[0]!.id,
      }),
    );
    assert.deepInclude(chip(), { upload: "failed", uploadError: "Network down" });
  }),
);

it.effect("a draft saved while a file was uploading reloads with that file to attach again", () =>
  Effect.gen(function* () {
    const s = Story.start(ComposerNoDeps, props).shared(DraftReviewComments, []);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.send(
      ComposerMessage.ChoseFiles({
        files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
      }),
    );
    const saved = s.current.pending.find(
      (pending) => pending.command.name === "t3/ComposerPersistDraft",
    )?.command.args as { readonly draft: StoredDraft } | undefined;
    for (const pending of s.current.pending) s.keepPending(pending.command);
    assert.deepInclude(saved?.draft.files?.[0], { name: "notes.txt", sizeBytes: 5 });

    // The page reloads before the upload lands: the draft has the chip but not the bytes.
    const next = Story.start(ComposerNoDeps, props).shared(DraftReviewComments, []);
    for (const pending of next.current.pending) next.keepPending(pending.command);
    next.keepPending("settings").keepPending("catalog").keepPending("notices");
    next.send(
      ComposerMessage.CompletedLoadComposerState({
        draft: saved!.draft,
        stash: [],
        voiceAvailable: false,
      }),
    );
    const contextId = saved!.draft.files![0]!.replaces[0];
    assert.deepInclude(
      promptEditorRecords(next.current.model, undefined).find(
        (record) => record.contextId === contextId,
      ),
      { title: "notes.txt", reattach: true },
    );
  }),
);

it.effect(
  "a draft saved while an image was uploading reloads with that image uploading again",
  () =>
    Effect.gen(function* () {
      const s = Story.start(ComposerNoDeps, props).shared(DraftReviewComments, []);
      for (const pending of s.current.pending) s.keepPending(pending.command);
      s.keepPending("settings").keepPending("catalog").keepPending("notices");
      // With text in the prompt the image gets its own chip, as in apps/web.
      s.send(ComposerMessage.UpdatedDraft({ value: "Look " }));
      for (const pending of s.current.pending) s.keepPending(pending.command);
      s.send(
        ComposerMessage.ChoseFiles({
          files: [new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" })],
        }),
      );
      for (const pending of s.current.pending) s.keepPending(pending.command);
      const staged = s.current.model.pending[0]!;
      const dataUrl = "data:image/png;base64,iVBORw==";
      s.send(ComposerMessage.ReadDraftImage({ id: staged.id, dataUrl }));
      const saved = s.current.pending.findLast(
        (pending) => pending.command.name === "t3/ComposerPersistDraft",
      )?.command.args as { readonly draft: StoredDraft } | undefined;
      for (const pending of s.current.pending) s.keepPending(pending.command);
      assert.deepInclude(saved?.draft.files?.[0], { name: "shot.png", dataUrl });

      // The page reloads before the upload lands: the image comes back from its saved bytes.
      const next = Story.start(ComposerNoDeps, props).shared(DraftReviewComments, []);
      for (const pending of next.current.pending) next.keepPending(pending.command);
      next.keepPending("settings").keepPending("catalog").keepPending("notices");
      next.send(
        ComposerMessage.CompletedLoadComposerState({
          draft: saved!.draft,
          stash: [],
          voiceAvailable: false,
        }),
      );
      assert.strictEqual(next.current.model.reattach.length, 0);
      assert.deepInclude(next.current.model.pending[0], {
        status: "uploading",
        dataUrl,
        previewUrl: dataUrl,
      });
      assert.strictEqual(next.current.model.pending[0]?.file.name, "shot.png");
      const contextId = saved!.draft.files![0]!.replaces[0];
      assert.deepInclude(
        promptEditorRecords(next.current.model, undefined).find(
          (record) => record.contextId === contextId,
        ),
        { upload: "uploading" },
      );
    }),
);

describe("Composer send", () => {
  // Story.explore can't seed shared state, which the draft's review comments are, so the send's
  // two outcomes are walked as explicit stories.
  const started = () => {
    const s = Story.start(ComposerNoDeps, props).shared(DraftReviewComments, []);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    return s;
  };
  const failSend = (s: ReturnType<typeof started>, text: string) =>
    s.send(ComposerMessage.FailedSend({ message: "offline", text, attachments: [], previews: {} }));

  it("a failed send restores its text into an empty draft", () => {
    const s = started();
    s.send(ComposerMessage.UpdatedDraft({ value: "Ship it" }));
    s.send(ComposerMessage.PressedSend({ alternate: false })).emitted(ComposerEvents.SentPrompt());
    // The draft clears as its send starts; the text now rides in the pending send.
    assert.strictEqual(s.current.model.draft, "");
    for (const pending of s.current.pending) s.keepPending(pending.command);
    failSend(s, "Ship it");
    assert.strictEqual(s.current.model.draft, "Ship it");
  });

  it("a failed send never overwrites what was typed since", () => {
    const s = started();
    s.send(ComposerMessage.UpdatedDraft({ value: "Ship it" }));
    s.send(ComposerMessage.PressedSend({ alternate: false })).emitted(ComposerEvents.SentPrompt());
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(ComposerMessage.UpdatedDraft({ value: "And the tests" }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    failSend(s, "Ship it");
    assert.strictEqual(s.current.model.draft, "And the tests");
  });
});

it("a recalled prompt brings back the threads it linked", () => {
  const linked = { threadId: ThreadId.make("thread-2"), title: "Fix the build" };
  const s = Story.start(ComposerNoDeps, {
    ...props,
    promptHistory: ["Compare with @thread", "Ship it"],
    promptHistoryMentions: [[linked], []],
  }).shared(DraftReviewComments, []);
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  // Recall places the caret in the prompt; that focus is not what this covers.
  const back = () => {
    s.send(ComposerMessage.PressedHistoryKey({ direction: "back" }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
  };
  back();
  assert.deepStrictEqual(s.current.model.threadMentions, []);
  back();
  assert.strictEqual(s.current.model.draft, "Compare with @thread");
  assert.deepStrictEqual(s.current.model.threadMentions, [linked]);
});

it.effect("a desktop capture keeps its window details once its upload lands", () =>
  Effect.gen(function* () {
    const s = Story.start(ComposerNoDeps, props).shared(DraftReviewComments, []);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    const source = {
      kind: "snap-shot" as const,
      capturedAt: "2026-12-01T12:00:00.000Z",
      appName: "Safari",
      windowTitle: "Docs",
    };
    s.send(ComposerMessage.StartedSnapShot({ id: "cap-1" })).send(
      ComposerMessage.ReceivedSnapShot({
        id: "cap-1",
        file: new File([new Uint8Array(4)], "shot.png", { type: "image/png" }),
        previewUrl: "blob:shot",
        source,
      }),
    );
    for (const pending of s.current.pending) s.keepPending(pending.command);
    const attachment = {
      type: "image" as const,
      id: ChatAttachmentId.make("att-shot"),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    s.send(
      ComposerMessage.SucceededUploadFile({
        attachment,
        previewUrl: "blob:shot",
        snapShotId: "cap-1",
      }),
    );
    const landed = s.current.model.attachments.find((entry) => entry.id === attachment.id);
    assert.deepStrictEqual(landed?.source, source);
    // The capture's window details go out on its image record, so the sent message keeps them.
    assert.deepInclude(attachmentContextRecords(attachmentReference(landed!), [landed!])[0], {
      kind: "image",
      source,
    });
  }),
);

const requestId = RuntimeRequestId.make("req-1");
const option = (label: string) => ({ label, description: `${label} option`, value: label });
const pendingQuestion: PendingQuestion = {
  requestId,
  dismissible: true,
  canRespond: true,
  questions: [
    {
      id: "db",
      header: "Database",
      question: "Which database?",
      options: [option("SQLite"), option("Postgres")],
      multiSelect: false,
      allowCustomAnswer: true,
    },
    {
      id: "tests",
      header: "Tests",
      question: "Which suites?",
      options: [option("unit"), option("e2e")],
      multiSelect: true,
      allowCustomAnswer: true,
    },
  ],
};

const startAsked = () => {
  const s = Story.start(ComposerNoDeps, { ...props, pendingQuestion });
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  return s;
};

describe("Composer question", () => {
  it("answers each question in turn and submits them together", () => {
    const s = startAsked();
    s.send(ComposerMessage.PickedQuestionOption({ value: "SQLite" }));
    // apps/web shows a single choice picked for a moment, then moves on.
    const pause = s.current.pending.find(
      (pending) => pending.command.name === "t3/ComposerWaitBeforeAdvance",
    );
    assert.isDefined(pause);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(ComposerMessage.ElapsedOptionPause({ requestId, questionId: "db" }));
    assert.strictEqual(s.current.model.questionDraft?.index, 1);
    s.send(ComposerMessage.PickedQuestionOption({ value: "unit" }))
      .send(ComposerMessage.PickedQuestionOption({ value: "e2e" }))
      .send(ComposerMessage.PressedSend({ alternate: false }));
    s.emitted(
      ComposerEvents.AnsweredQuestion({
        requestId,
        answers: { db: "SQLite", tests: ["unit", "e2e"] },
      }),
    );
  });

  it("takes a typed answer from the prompt, leaving the thread's draft alone", () => {
    const s = startAsked();
    s.send(ComposerMessage.EditedPrompt({ value: "MySQL", cursor: 5, textChanged: true }));
    assert.strictEqual(s.current.model.draft, "");
    s.send(ComposerMessage.PressedSendKey({ alternate: false }));
    assert.strictEqual(s.current.model.questionDraft?.index, 1);
    s.send(ComposerMessage.PressedPreviousQuestion());
    assert.strictEqual(s.current.model.questionDraft?.answers["db"]?.customAnswer, "MySQL");
  });

  it("an option picked over typed text sets the text aside in the thread's draft", () => {
    const s = startAsked();
    s.send(ComposerMessage.EditedPrompt({ value: "Maybe both?", cursor: 11, textChanged: true }));
    s.send(ComposerMessage.PickedQuestionOption({ value: "Postgres" }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    assert.strictEqual(s.current.model.draft, "Maybe both?");
    assert.deepStrictEqual(s.current.model.questionDraft?.answers["db"], {
      customAnswer: "",
      selectedOptionValues: ["Postgres"],
    });
  });

  it("dismisses a dismissible question without an answer", () => {
    const s = startAsked();
    s.send(ComposerMessage.PressedDismissQuestion());
    s.emitted(ComposerEvents.DismissedQuestion({ requestId }));
  });
});
