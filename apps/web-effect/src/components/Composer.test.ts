import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  ChatAttachmentId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import {
  environmentContextRecord,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";
import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { ComposerEvents, ComposerMessage, ComposerNoDeps } from "./Composer.ts";
import { type ComposerProps } from "./composer/composerState.ts";
import { Toast } from "../ui/index.ts";
import { DraftReviewComments } from "./composer/reviewComments.ts";
import { DraftPendingKeys } from "./composer/pendingKeys.ts";
import { CodexFeedbackSubmissions } from "./composer/codexFeedback.ts";
import { HeldSendFailures } from "./composer/heldSends.ts";
import { DraftUploads } from "../services/AttachmentUploads.ts";
import { MEMORY_COMPOSER_CATALOG } from "../services/ComposerApi.test-fixtures.ts";
import type { StoredDraft } from "../domain/composer/composerSchemas.ts";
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
      s.loaded("catalog", MEMORY_COMPOSER_CATALOG).send(
        ComposerMessage.ArrivedQuestion({ requestId }),
      );
      const settle = () => {
        for (const pending of s.current.pending) s.keepPending(pending.command);
      };
      settle();
      s.send(ComposerMessage.EditedPrompt({ value: "Maybe this", cursor: 10, textChanged: true }));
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

      s.send(ComposerMessage.EditedPrompt({ value: "Maybe this", cursor: 10, textChanged: true }));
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
    ComposerMessage.ChangedVoiceDestination({ available: true, noDestination: false }),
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

// apps/web's sendStandaloneCommand, as the goal line's Resume and Clear use it.
describe("Composer machine mentions", () => {
  const laptop = EnvironmentId.make("env-laptop");
  const record = environmentContextRecord(laptop, "Laptop");
  const started = () => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, []);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("notices");
    return s.loaded("catalog", MEMORY_COMPOSER_CATALOG);
  };
  const mention = (s: ReturnType<typeof started>, offered: boolean) => {
    s.send(ComposerMessage.UpdatedDraft({ value: "work on @lap" }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.loaded("environments", {
      offered,
      environments: [
        { environmentId: props.environmentId, label: "Laptop server", machine: "server" },
        { environmentId: laptop, label: "Laptop", machine: "laptop" },
      ],
      linked: [],
    });
    s.send(ComposerMessage.PickedMenuItem({ id: `environment:${laptop}` }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
  };

  it("`@` names another machine, whose record the draft keeps and the message sends, as apps/web", () => {
    const s = started();
    mention(s, true);
    assert.strictEqual(s.current.model.draft, `work on ${formatComposerContextReference(record)} `);
    assert.deepStrictEqual(s.current.model.annotations, [record]);

    s.send(ComposerMessage.PressedSend({ alternate: false }));
    const args = s.current.pending
      .filter((pending) => pending.command.name === "t3/ComposerSendPrompt")
      .at(-1)?.command.args;
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.emitted(ComposerEvents.SentPrompt());
    assert.deepInclude(
      args !== null && typeof args === "object" && "input" in args ? args.input : {},
      { annotations: [record] },
    );
  });

  it("offers no machines where the composer's environment offers no links", () => {
    const s = started();
    mention(s, false);
    assert.strictEqual(s.current.model.draft, "work on @lap");
    assert.deepStrictEqual(s.current.model.annotations, []);
  });
});

it.effect(
  "folded pastes start at pasted-text.txt again once their chips are removed, as apps/web (#53533)",
  () =>
    Effect.sync(() => {
      const s = Story.start(ComposerNoDeps, props)
        .shared(DraftReviewComments, [])
        .shared(DraftPendingKeys, [])
        .shared(CodexFeedbackSubmissions, [])
        .shared(HeldSendFailures, [])
        .shared(DraftUploads, {});
      for (const pending of s.current.pending) s.keepPending(pending.command);
      s.keepPending("settings").keepPending("catalog").keepPending("notices");
      const paste = () => {
        s.send(
          ComposerMessage.PastedLongText({
            text: "x".repeat(40_000),
            selection: { start: 0, end: 0 },
          }),
        );
        for (const pending of s.current.pending) s.keepPending(pending.command);
      };
      const names = () => s.model.pending.map((entry) => entry.file.name);
      paste();
      paste();
      assert.deepStrictEqual(names(), ["pasted-text.txt", "pasted-text-2.txt"]);
      for (const entry of s.model.pending) {
        s.send(ComposerMessage.RemovedPendingAttachment({ id: entry.id }));
        for (const pending of s.current.pending) s.keepPending(pending.command);
      }
      paste();
      assert.deepStrictEqual(names(), ["pasted-text.txt"]);
    }),
);

it.effect(
  "a large paste in a queued-message edit gets its own filename, as apps/web (#53878)",
  () =>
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
      s.send(
        ComposerMessage.ReceivedReplaceRequest({
          seq: 1,
          id: "run-1",
          text: "Queued text",
          attachments: [
            {
              type: "file",
              id: ChatAttachmentId.make("attachment-1"),
              name: "pasted-text.txt",
              mimeType: "text/plain",
              sizeBytes: 40_000,
            },
          ],
          previews: {},
        }),
      );
      settle();
      s.emitted(ComposerEvents.HandledRequest({ seq: 1 }));
      s.send(
        ComposerMessage.PastedLongText({
          text: "x".repeat(40_000),
          selection: { start: 0, end: 0 },
        }),
      );
      settle();
      assert.deepStrictEqual(
        s.model.pending.map((entry) => entry.file.name),
        ["pasted-text-2.txt"],
      );
    }),
);

describe("Composer raw audio", () => {
  const hearing = {
    ...MEMORY_COMPOSER_CATALOG,
    providers: MEMORY_COMPOSER_CATALOG.providers.map((provider) => ({
      ...provider,
      models: provider.models.map((model) => ({ ...model, supportsAudioInput: true })),
    })),
  };
  const audioProps = {
    ...props,
    provider: ProviderInstanceId.make("devReplay"),
    model: "showcase",
  };
  const start = (choice: boolean | null) => {
    const s = Story.start(ComposerNoDeps, audioProps)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("notices");
    s.loaded("catalog", hearing);
    s.send(ComposerMessage.CompletedLoadComposerState({ draft: null, stash: [] }))
      .send(ComposerMessage.ChangedVoiceDestination({ available: true, noDestination: false }))
      .send(ComposerMessage.ChangedVoiceRawChoice({ choice }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    return s;
  };
  const pendingNames = (s: ReturnType<typeof start>) =>
    s.current.pending.map((pending) => pending.command.name);

  it("records a voice note for a model that hears audio and attaches it, as apps/web", () => {
    const s = start(true);
    s.send(ComposerMessage.PressedVoice());
    assert.include(pendingNames(s), "t3/ComposerStartRawVoice");
    assert.isTrue(s.current.model.voiceRaw);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(ComposerMessage.StartedVoice()).send(ComposerMessage.PressedVoice());
    assert.include(pendingNames(s), "t3/ComposerStopRawVoice");
    assert.notInclude(pendingNames(s), "t3/ComposerStopVoice");
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(
      ComposerMessage.SucceededRawVoice({
        file: new File([new Uint8Array(44 + 32_000)], "recording-1765000000000.wav", {
          type: "audio/wav",
        }),
      }),
    );
    assert.strictEqual(s.current.model.voice, "idle");
    assert.include(s.current.model.draft, "Voice");
    assert.include(pendingNames(s), "t3/ComposerUploadFile");
  });

  it("a question prompt no longer discards a voice note being recorded, as apps/web (#56073)", () => {
    const s = start(true);
    s.send(ComposerMessage.PressedVoice());
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(ComposerMessage.StartedVoice())
      .props({ ...audioProps, pendingQuestion })
      .send(ComposerMessage.ArrivedQuestion({ requestId }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    assert.strictEqual(s.current.model.voice, "recording");
    assert.notInclude(pendingNames(s), "t3/ComposerCancelVoice");
    s.send(ComposerMessage.PressedFinishVoice());
    assert.include(pendingNames(s), "t3/ComposerStopRawVoice");
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(
      ComposerMessage.SucceededRawVoice({
        file: new File([new Uint8Array(44 + 32_000)], "recording-1765000000000.wav", {
          type: "audio/wav",
        }),
      }),
    );
    // The note belongs to the thread's draft, not the question's answer.
    assert.include(s.current.model.draft, "Voice");
    assert.deepStrictEqual(s.current.model.questionAttachments, []);
  });

  it("the first press on a model that hears audio dictates and says raw audio exists, once", () => {
    const s = start(null);
    s.send(ComposerMessage.PressedVoice());
    assert.include(pendingNames(s), "t3/ComposerStartVoice");
    assert.include(pendingNames(s), "t3/ComposerDeclineRawAudio");
    assert.isFalse(s.current.model.voiceRaw);
    assert.strictEqual(s.current.model.voiceRawChoice, false);
  });
});

describe("Composer /fork", () => {
  const started = (overrides: Partial<ComposerProps>) => {
    const s = Story.start(ComposerNoDeps, { ...props, ...overrides })
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    return s;
  };
  const fork = { sourceThreadId: ThreadId.make("thread-1"), runId: RunId.make("run-1") };
  const consume = (seq: number) =>
    ComposerMessage.ReceivedConsumeForkRequest({
      seq,
      expected: "/fork",
      rangeStart: 0,
      rangeEnd: 5,
      ...fork,
    });

  it("keeps the draft until the thread finds its reply, then forks there, as apps/web (#56335)", () => {
    const s = started({ fork: true });
    s.send(ComposerMessage.UpdatedDraft({ value: "/fork" })).keepPending("serverConfig");
    s.send(ComposerMessage.PressedSend({ alternate: false })).emitted(
      ComposerEvents.RequestedFork({ expected: "/fork", rangeStart: 0, rangeEnd: 5 }),
    );
    assert.strictEqual(s.current.model.draft, "/fork");
    // A draft edited while history loaded is the user's now: it stays, and nothing forks.
    s.send(ComposerMessage.UpdatedDraft({ value: "/fork it" }));
    s.send(consume(1)).emitted(ComposerEvents.HandledRequest({ seq: 1 }));
    assert.strictEqual(s.current.model.draft, "/fork it");
    s.send(ComposerMessage.UpdatedDraft({ value: "/fork" }));
    s.send(consume(2)).emitted(
      ComposerEvents.ConfirmedFork(fork),
      ComposerEvents.HandledRequest({ seq: 2 }),
    );
    assert.strictEqual(s.current.model.draft, "");
  });

  it("with no reply to fork stays in the draft instead of sending, as apps/web (#56335)", () => {
    const s = started({ fork: false });
    s.send(ComposerMessage.UpdatedDraft({ value: "/fork" })).keepPending("serverConfig");
    s.send(ComposerMessage.PressedSend({ alternate: false }));
    assert.strictEqual(s.current.model.draft, "/fork");
    assert.isFalse(
      s.current.pending.some((pending) => pending.command.name === "t3/ComposerSendPrompt"),
    );
  });
});
