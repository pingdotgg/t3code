import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Story from "effect/ui/testing/Story";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ComposerMessage, ComposerNoDeps } from "./Composer.ts";
import { Toast } from "../ui/index.ts";
import { DraftReviewComments } from "./composer/reviewComments.ts";
import { DraftPendingKeys } from "./composer/pendingKeys.ts";
import { CodexFeedbackSubmissions } from "./composer/codexFeedback.ts";
import { HeldSendFailures } from "./composer/heldSends.ts";
import { DraftUploads } from "../services/AttachmentUploads.ts";
import { ComposerCatalog } from "../domain/composer/composerSchemas.ts";
import type { StoredDraft } from "../domain/composer/composerSchemas.ts";
import type { PendingQuestion } from "../model.ts";

const memoryEnvironmentId = EnvironmentId.make("env-local");
// Enough of a catalog for a question to take files: Codex, with uploads up to 50 MiB.
const CATALOG = Schema.decodeSync(ComposerCatalog)({
  freshContextSupported: true,
  fileAttachmentMaxBytes: 50 * 1024 * 1024,
  multipleModelsSupported: true,
  environmentId: "env-local",
  serverVersion: null,
  providers: [
    {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      supportedRuntimeModes: ["approval-required", "auto", "full-access"],
      showInteractionModeToggle: true,
      enabled: true,
      pickerReady: true,
      offersSetup: false,
      statusMessage: "",
      models: [{ slug: "gpt-5", name: "GPT-5", descriptors: [] }],
      skills: [],
      slashCommands: [],
    },
  ],
});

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

it.effect("a picked image keeps its uploaded bytes when its upload lands before its own read", () =>
  Effect.sync(() => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    const settle = () => {
      for (const pending of s.current.pending) s.keepPending(pending.command);
    };
    settle();
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    const image = (id: string) => ({
      type: "image" as const,
      id: ChatAttachmentId.make(id),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
      environmentId: memoryEnvironmentId,
    });
    const dataUrl = "data:image/png;base64,iVBORw==";
    // A picked image whose upload lands before the draft's own read of it.
    s.send(
      ComposerMessage.ChoseFiles({
        files: [new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" })],
      }),
    );
    settle();
    const staged = s.current.model.pending[0]!;
    s.send(
      ComposerMessage.SucceededUploadFile({
        attachment: image("upload-picked"),
        previewUrl: null,
        pendingId: staged.id,
        dataUrl,
      }),
    );
    const saved = s.current.pending.findLast(
      (pending) => pending.command.name === "t3/ComposerPersistDraft",
    )?.command.args as { readonly draft: StoredDraft } | undefined;
    settle();
    assert.deepStrictEqual(saved?.draft.imageBytes, { "upload-picked": dataUrl });
  }),
);

const requestId = RuntimeRequestId.make("req-1");
const threadScope = scopedThreadKey({
  environmentId: memoryEnvironmentId,
  threadId: ThreadId.make("thread-1"),
});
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

describe("Composer question", () => {
  it("a set-aside image the draft already holds a copy of is released, and undo leaves it out, as apps/web", () => {
    const existing = {
      type: "image" as const,
      id: ChatAttachmentId.make("att-existing"),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    const attachment = { ...existing, id: ChatAttachmentId.make("att-copy") };
    // The copy finished uploading before the option was picked, or only after.
    for (const uploadedFirst of [true, false]) {
      const s = Story.start(ComposerNoDeps, { ...props, pendingQuestion })
        .shared(DraftReviewComments, [])
        .shared(DraftPendingKeys, [])
        .shared(HeldSendFailures, [])
        .shared(DraftUploads, {})
        .given((model) => ({
          ...model,
          attachments: [existing],
          imageKeys: { [existing.id]: "same-image" },
        }));
      s.keepPending("settings").keepPending("notices");
      s.loaded("catalog", CATALOG).send(ComposerMessage.ArrivedQuestion({ requestId }));
      const settle = () => {
        for (const pending of s.current.pending) s.keepPending(pending.command);
      };
      settle();
      s.send(
        ComposerMessage.EditedPrompt({
          seq: 1,
          value: "Maybe this",
          cursor: 10,
          textChanged: true,
        }),
      );
      s.send(
        ComposerMessage.ChoseFiles({
          files: [new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" })],
        }),
      );
      const [staged] = s.current.model.questionAttachments;
      assert.isDefined(staged);
      settle();
      const landed = ComposerMessage.SucceededUploadFile({
        attachment,
        previewUrl: null,
        pendingId: staged.id,
        dedupKey: "same-image",
      });
      if (uploadedFirst) s.send(landed);
      settle();
      s.send(ComposerMessage.PickedQuestionOption({ value: "Postgres" })).sent(
        Toast.ScopedOwner,
        Toast.addScoped(threadScope, {
          id: "composer-question-set-aside",
          variant: "info",
          title: "Your typed text was set aside",
          description: "It will be back in the composer once the question is answered.",
        }),
      );
      if (!uploadedFirst) {
        settle();
        s.send(landed);
      }
      const released = s.current.pending.some(
        (pending) =>
          pending.command.name === "t3/ComposerReleaseUpload" &&
          (pending.command.args as { readonly id: string }).id === staged.id,
      );
      assert.isTrue(released);
      settle();
      assert.deepStrictEqual(s.current.model.attachments, [existing]);

      s.send(
        ComposerMessage.EditedPrompt({
          seq: 1,
          value: "Maybe this",
          cursor: 10,
          textChanged: true,
        }),
      );
      settle();
      assert.deepStrictEqual(s.current.model.attachments, [existing]);
      assert.deepStrictEqual(s.current.model.questionAttachments, []);
    }
  });
});

// The start's failure can land after the user cancelled it; the cancel wins.
it("a dictation's start that fails after Cancel shows nothing", () => {
  const s = Story.start(ComposerNoDeps, props)
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
  const settle = () => {
    for (const pending of s.current.pending) s.keepPending(pending.command);
  };
  settle();
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  s.send(ComposerMessage.CompletedLoadComposerState({ draft: null, stash: [] })).send(
    ComposerMessage.ChangedVoiceDestination({
      available: true,
      noDestination: false,
      disconnected: null,
    }),
  );
  settle();
  s.send(ComposerMessage.PressedVoice());
  settle();
  assert.strictEqual(s.current.model.voice, "starting");
  s.send(ComposerMessage.CancelledVoice());
  settle();
  s.send(
    ComposerMessage.FailedVoice({
      error: { message: "Could not start voice recording.", code: "start-failed", recording: null },
    }),
  );
  assert.strictEqual(s.current.model.voice, "idle");
  assert.strictEqual(s.current.model.voiceError, null);
});
