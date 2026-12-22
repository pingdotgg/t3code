import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { makeThreadRequestsResolvedAnnouncer } from "@t3tools/client-runtime/state/thread-requests";
import type { CodexFeedbackSubmission } from "@t3tools/client-runtime/state/threads";
import {
  ChatAttachmentId,
  ComposerContextId,
  EnvironmentId,
  type ImageContextRecord,
  type TerminalContextRecord,
  MessageId,
  ProjectId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  environmentContextRecord,
  formatComposerContextReference,
  threadContextRecord,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { mSource } from "gt-i18n";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";

import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import {
  ComposerEvents,
  ComposerMessage,
  ComposerNoDeps,
  promptEditorRecords,
  ReadMovedUploads,
} from "./Composer.ts";
import { DismissedProviderStatuses, type ComposerProps } from "./composer/composerState.ts";
import { Toast } from "../ui/index.ts";
import { DraftReviewComments } from "./composer/reviewComments.ts";
import { DraftPendingKeys } from "./composer/pendingKeys.ts";
import { reviewCommentContextId } from "./panel/reviewCommentContext.ts";
import { explainPullRequestHandoff } from "./pullRequest/pullRequestHandoff.ts";
import { CodexFeedbackSubmissions } from "./composer/codexFeedback.ts";
import { HeldSendFailures } from "./composer/heldSends.ts";
import { DraftUploads } from "../services/AttachmentUploads.ts";
import { MEMORY_COMPOSER_CATALOG } from "../services/ComposerApi.test-fixtures.ts";
import {
  CheckStashThreadMentions,
  PlayUploadedVideo,
  ResolveLocalFilePaths,
} from "./composer/attachmentCommands.ts";
import { MAX_COMPRESSIBLE_SOURCE_BYTES } from "../lib/imageCompression.ts";
import { permissionItems } from "./composer/ComposerControls.ts";
import type { ProviderStatusNotice, StoredDraft } from "../domain/composer/composerSchemas.ts";
import {
  attachmentContextId,
  attachmentContextRecords,
  attachmentReference,
} from "../domain/composer/composerLogic.ts";
import type { PendingQuestion } from "../model.ts";
import {
  addQuestionTranscript,
  PendingQuestionDrafts,
  withQuestionDraft,
} from "./composer/questionDrafts.ts";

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
  welcomeSetup: null,
  welcomeGuided: true,
  environmentId: EnvironmentId.make("local"),
  computer: null,
};

it.effect("dismissing a provider notice writes the session's dismissals, not module state", () =>
  Effect.sync(() => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {})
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
    const next = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    assert.notProperty(next.current.model, "dismissedProviderStatus");
  }),
);

it.effect("a provider Welcome can set up opens Welcome for it on its computer (#49783)", () =>
  Effect.sync(() => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {})
      .shared(DismissedProviderStatuses, []);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.send(
      ComposerMessage.ReceivedProviderStatus({
        notice: { ...notice, welcomeSetup: "install" },
      }),
    ).send(ComposerMessage.PressedSetUpProvider());
    const open = s.current.pending.find(
      (pending) => pending.command.name === "t3/ComposerOpenWelcomeSetup",
    );
    assert.deepStrictEqual(open?.command.args, {
      environmentId: notice.environmentId,
      instanceId: notice.instanceId,
    });
  }),
);

it.effect("a parent's ask edits the draft once and is acknowledged by its seq", () =>
  Effect.sync(() => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.send(ComposerMessage.ReceivedInsert({ seq: 3, text: "Review this" }));
    assert.strictEqual(s.current.model.draft, "Review this");
    // The parent clears its ask on this, so a remounted composer has nothing to insert again.
    s.emitted(ComposerEvents.HandledRequest({ seq: 3 }));
  }),
);

it.effect("Edit from here puts a message's terminal excerpt back under its chip, as apps/web", () =>
  Effect.sync(() => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    const terminal: TerminalContextRecord = {
      version: 1,
      kind: "terminal",
      contextId: ComposerContextId.make("terminal_t-1"),
      label: "Terminal 1 line 3",
      terminalId: "term-1",
      terminalLabel: "Terminal 1",
      lineStart: 3,
      lineEnd: 3,
      text: "npm ERR!",
    };
    s.send(
      ComposerMessage.ReceivedInsert({
        seq: 1,
        text: `Why ${formatComposerContextReference(terminal)}`,
        context: [terminal],
      }),
    ).emitted(ComposerEvents.HandledRequest({ seq: 1 }));
    assert.deepStrictEqual(s.current.model.annotations, [terminal]);
  }),
);

it.effect("a stash naming an unlinked machine's thread stays put, as apps/web", () =>
  Effect.sync(() => {
    const elsewhere = EnvironmentId.make("env-elsewhere");
    const entry = {
      id: "stash-1",
      createdAt: "2026-12-01T00:00:00.000Z",
      text: "Compare with that thread",
      attachments: [],
      previews: {},
      imageBytes: {},
      context: {
        annotations: [],
        threadMentions: [
          { threadId: ThreadId.make("thread-far"), title: "Far", environmentId: elsewhere },
        ],
        replyTo: null,
      },
    };
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {})
      .given((model) => ({ ...model, stash: [entry] }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.send(ComposerMessage.RestoredStash({ id: entry.id }));
    s.resolve(
      CheckStashThreadMentions,
      ComposerMessage.RestoredStash({ id: entry.id, mentionsReadable: false }),
    ).sent(
      Toast.Owner,
      Toast.add({
        id: "composer-stash-thread-mentions",
        variant: "error",
        title: "Stashed thread mentions belong to another environment",
        description: "Restore this prompt in an environment that can read those threads.",
      }),
    );
    assert.strictEqual(s.current.model.draft, "");
    assert.lengthOf(s.current.model.stash, 1);
  }),
);

it.effect("a template's Use template adds its prompt once at the draft's end, as apps/web", () =>
  Effect.sync(() => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    const template = {
      artifactKind: "presentation" as const,
      displayName: "Q4 deck",
      skillDirectory: "/skills/deck",
      skillName: "artifact-template-deck",
    };
    s.send(ComposerMessage.UpdatedDraft({ value: "Hi" }));
    s.send(ComposerMessage.ReceivedArtifactTemplateRequest({ seq: 4, template }));
    // The prompt takes focus, as apps/web's scheduleComposerFocus.
    for (const pending of s.current.pending) s.keepPending(pending.command);
    const prompt = "Hi Create a presentation using the $artifact-template-deck template about…";
    assert.strictEqual(s.current.model.draft, prompt);
    s.emitted(ComposerEvents.HandledRequest({ seq: 4 }));
    s.send(ComposerMessage.ReceivedArtifactTemplateRequest({ seq: 5, template }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    assert.strictEqual(s.current.model.draft, prompt);
    s.emitted(ComposerEvents.HandledRequest({ seq: 5 }));
  }),
);

it.effect("a pull request panel's ask joins the draft after what is typed, as apps/web", () =>
  Effect.sync(() => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.send(ComposerMessage.UpdatedDraft({ value: "First:" }));
    const handoff = explainPullRequestHandoff({
      number: 142,
      title: "Fix the sidebar",
      url: "https://github.com/pingdotgg/t3code/pull/142",
      headBranch: "fix/sidebar",
      baseBranch: "main",
      state: "open",
      isDraft: false,
    });
    s.send(ComposerMessage.ReceivedHandoff({ handoff }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    assert.isTrue(s.current.model.draft.startsWith("First:\n\n"));
    assert.isTrue(s.current.model.draft.endsWith("Explain this pull request."));
    assert.deepStrictEqual(
      collectComposerContextReferences(s.current.model.draft).map((ref) => ref.contextId),
      [reviewCommentContextId(handoff.reviewComments[0]?.id ?? "")],
    );
  }),
);

it.effect("a rewound file's chip shows its upload, not an unavailable context", () =>
  Effect.sync(() => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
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

it.effect(
  "moving a draft to another machine clears its stale uploads, and moving back restores them",
  () =>
    Effect.sync(() => {
      const other = EnvironmentId.make("environment-other");
      const s = Story.start(ComposerNoDeps, props)
        .shared(DraftReviewComments, [])
        .shared(DraftPendingKeys, [])
        .shared(CodexFeedbackSubmissions, [])
        .shared(HeldSendFailures, [])
        .shared(DraftUploads, {});
      for (const pending of s.current.pending) s.keepPending(pending.command);
      s.keepPending("settings").keepPending("catalog").keepPending("notices");
      const upload = (id: string, name: string) => ({
        type: "file" as const,
        id: ChatAttachmentId.make(id),
        name,
        mimeType: "text/plain",
        sizeBytes: 4,
        environmentId: memoryEnvironmentId,
      });
      const local = upload("upload-local", "local.txt");
      const lost = upload("upload-lost", "lost.txt");
      s.send(ComposerMessage.SucceededUploadFile({ attachment: local, previewUrl: null }));
      for (const pending of s.current.pending) s.keepPending(pending.command);
      s.send(ComposerMessage.SucceededUploadFile({ attachment: lost, previewUrl: null }));
      for (const pending of s.current.pending) s.keepPending(pending.command);
      assert.strictEqual(s.current.model.attachments.length, 2);

      s.props({ ...props, environmentId: other });
      for (const pending of s.current.pending) s.keepPending(pending.command);
      s.keepPending("catalog").keepPending("notices");
      const key = s.current.subscriptions().find((entry) => entry.includes("moved-uploads"));
      assert.isDefined(key);
      s.subscription(key!, ComposerMessage.MovedUploadsMachine({ environmentId: other }));
      // The page still has the local file's bytes; the other one's are gone.
      const bytes = new File(["data"], "local.txt", { type: "text/plain" });
      s.resolve(
        ReadMovedUploads,
        ComposerMessage.ReadMovedUploads({
          environmentId: other,
          attachmentIds: [local.id, lost.id],
          held: [{ attachmentId: local.id, file: bytes }],
        }),
      );

      assert.deepStrictEqual(s.current.model.attachments, []);
      assert.strictEqual(s.current.model.pending[0]?.file, bytes);
      assert.deepStrictEqual(s.current.model.pending[0]?.replaces, [attachmentContextId(local)]);
      const upload1 = s.current.pending.find(
        (pending) => pending.command.name === "t3/ComposerUploadFile",
      )?.command.args as { readonly environmentId: EnvironmentId } | undefined;
      assert.strictEqual(upload1?.environmentId, other);
      assert.deepInclude(
        promptEditorRecords(s.current.model, undefined).find(
          (record) => record.contextId === attachmentContextId(lost),
        ),
        { title: "lost.txt", reattach: true },
      );
      assert.isFalse(s.current.subscriptions().some((entry) => entry.includes("moved-uploads")));

      // Moving back takes up the upload the first machine kept, as apps/web's previous upload.
      for (const pending of s.current.pending) s.keepPending(pending.command);
      const again = { ...local, id: ChatAttachmentId.make("upload-again"), environmentId: other };
      s.send(
        ComposerMessage.SucceededUploadFile({
          attachment: again,
          previewUrl: null,
          pendingId: s.current.model.pending[0]!.id,
        }),
      );
      for (const pending of s.current.pending) s.keepPending(pending.command);
      assert.deepStrictEqual(s.current.model.attachments, [again]);
      s.props({ ...props });
      for (const pending of s.current.pending) s.keepPending(pending.command);
      s.keepPending("catalog").keepPending("notices");
      const back = s.current.subscriptions().find((entry) => entry.includes("moved-uploads"));
      s.subscription(
        back!,
        ComposerMessage.MovedUploadsMachine({ environmentId: memoryEnvironmentId }),
      );
      s.resolve(
        ReadMovedUploads,
        ComposerMessage.ReadMovedUploads({
          environmentId: memoryEnvironmentId,
          attachmentIds: [again.id],
          held: [{ attachmentId: again.id, file: bytes }],
        }),
      );
      assert.deepStrictEqual(s.current.model.attachments, [local]);
      assert.include(s.current.model.draft, attachmentContextId(local));
      assert.notInclude(s.current.model.draft, attachmentContextId(again));
    }),
);

it.effect(
  "a draft voice note whose URL can't be minted reads Unavailable at once, as apps/web (#55091)",
  () =>
    Effect.sync(() => {
      const voice = {
        type: "file" as const,
        id: ChatAttachmentId.make("upload-voice"),
        name: "recording-1765000000000.wav",
        mimeType: "audio/wav",
        sizeBytes: 44 + 32_000 * 3,
        environmentId: memoryEnvironmentId,
      };
      const s = Story.start(ComposerNoDeps, props)
        .shared(DraftReviewComments, [])
        .shared(DraftPendingKeys, [])
        .shared(CodexFeedbackSubmissions, [])
        .shared(HeldSendFailures, [])
        .shared(DraftUploads, {});
      for (const pending of s.current.pending) s.keepPending(pending.command);
      s.keepPending("settings").keepPending("catalog").keepPending("notices");
      s.send(
        ComposerMessage.CompletedLoadComposerState({
          draft: { text: attachmentReference(voice), attachments: [voice] },
          stash: [],
        }),
      );
      for (const pending of s.current.pending) s.keepPending(pending.command);
      const contextId = attachmentContextId(voice);
      const chip = () =>
        promptEditorRecords(s.current.model, undefined).find(
          (record) => record.contextId === contextId,
        );
      assert.deepInclude(chip(), { voiceSeconds: 3, previewUnavailable: false });
      s.send(ComposerMessage.RequestedVoiceChipSource({ contextId }));
      s.resolve(PlayUploadedVideo, ComposerMessage.FailedVoicePreview({ id: voice.id }));
      assert.deepInclude(chip(), { previewUrl: null, previewUnavailable: true });
    }),
);

it.effect("a reloaded draft's image goes up again on the new machine from its kept bytes", () =>
  Effect.sync(() => {
    const other = EnvironmentId.make("environment-other");
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make("upload-image"),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
      environmentId: memoryEnvironmentId,
    };
    const dataUrl = "data:image/png;base64,iVBORw==";
    const s = Story.start(ComposerNoDeps, { ...props, environmentId: other })
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.send(
      ComposerMessage.CompletedLoadComposerState({
        draft: { text: "", attachments: [image], imageBytes: { [image.id]: dataUrl } },
        stash: [],
      }),
    );
    for (const pending of s.current.pending) s.keepPending(pending.command);
    const key = s.current.subscriptions().find((entry) => entry.includes("moved-uploads"));
    s.subscription(key!, ComposerMessage.MovedUploadsMachine({ environmentId: other }));
    // The page's queue lost the bytes with the reload; the draft kept them.
    s.resolve(
      ReadMovedUploads,
      ComposerMessage.ReadMovedUploads({
        environmentId: other,
        attachmentIds: [image.id],
        held: [],
      }),
    );
    assert.deepStrictEqual(s.current.model.attachments, []);
    assert.deepStrictEqual(s.current.model.reattach, []);
    assert.deepInclude(s.current.model.pending[0], { status: "uploading", dataUrl });
    assert.strictEqual(s.current.model.pending[0]?.file.name, "shot.png");
  }),
);

it.effect(
  "an image pasted over selected text takes its place as a chip, as apps/web (#51660)",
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
      s.send(ComposerMessage.EditedPrompt({ value: "Draft", cursor: 0, textChanged: true }));
      s.send(
        ComposerMessage.ResolvedDrop({
          files: [new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" })],
          mentions: [],
          errors: [],
          selection: { start: 0, end: 5 },
        }),
      );
      const draft = s.current.model.draft;
      assert.notInclude(draft, "Draft");
      assert.strictEqual(collectComposerContextReferences(draft).length, 1);
    }),
);

it.effect("an image keeps its uploaded bytes when its own read is late, or it is a capture", () =>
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
    settle();
    // A desktop capture, which no read covers.
    s.send(
      ComposerMessage.SucceededUploadFile({
        attachment: image("upload-capture"),
        previewUrl: null,
        snapShotId: "capture-1",
        dataUrl,
      }),
    );
    const saved = s.current.pending.findLast(
      (pending) => pending.command.name === "t3/ComposerPersistDraft",
    )?.command.args as { readonly draft: StoredDraft } | undefined;
    settle();
    assert.deepStrictEqual(saved?.draft.imageBytes, {
      "upload-picked": dataUrl,
      "upload-capture": dataUrl,
    });
  }),
);

it.effect("a draft saved while a file was uploading reloads with that file to attach again", () =>
  Effect.sync(() => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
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
    const next = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of next.current.pending) next.keepPending(pending.command);
    next.keepPending("settings").keepPending("catalog").keepPending("notices");
    next.send(
      ComposerMessage.CompletedLoadComposerState({
        draft: saved!.draft,
        stash: [],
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
    Effect.sync(() => {
      const s = Story.start(ComposerNoDeps, props)
        .shared(DraftReviewComments, [])
        .shared(DraftPendingKeys, [])
        .shared(CodexFeedbackSubmissions, [])
        .shared(HeldSendFailures, [])
        .shared(DraftUploads, {});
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
      const next = Story.start(ComposerNoDeps, props)
        .shared(DraftReviewComments, [])
        .shared(DraftPendingKeys, [])
        .shared(CodexFeedbackSubmissions, [])
        .shared(HeldSendFailures, [])
        .shared(DraftUploads, {});
      for (const pending of next.current.pending) next.keepPending(pending.command);
      next.keepPending("settings").keepPending("catalog").keepPending("notices");
      next.send(
        ComposerMessage.CompletedLoadComposerState({
          draft: saved!.draft,
          stash: [],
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

it("a drawing saved over a draft image takes its chip and uploads again", () => {
  const s = Story.start(ComposerNoDeps, props)
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  const shot = {
    type: "image" as const,
    id: ChatAttachmentId.make("att-shot"),
    name: "shot.png",
    mimeType: "image/png",
    sizeBytes: 4,
  };
  s.send(
    ComposerMessage.ReceivedInsert({
      seq: 1,
      text: `Look at ${attachmentReference(shot)}`,
      attachments: [shot],
    }),
  ).emitted(ComposerEvents.HandledRequest({ seq: 1 }));
  for (const pending of s.current.pending) s.keepPending(pending.command);
  const drawn = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
  s.send(ComposerMessage.SavedImageDrawing({ key: shot.id, file: drawn }));
  const upload = s.current.pending.find(
    (pending) => pending.command.name === "t3/ComposerUploadFile",
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);
  assert.isDefined(upload);
  assert.deepStrictEqual(s.current.model.attachments, []);
  assert.deepInclude(s.current.model.pending[0], {
    file: drawn,
    replaces: [attachmentContextId(shot)],
  });
  assert.deepInclude(
    promptEditorRecords(s.current.model, undefined).find(
      (record) => record.contextId === attachmentContextId(shot),
    ),
    { upload: "uploading" },
  );
});

describe("Composer attachment slots", () => {
  it("an image too large to compress does not take the last slot (#52411)", () => {
    const held = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) => ({
      type: "file" as const,
      id: ChatAttachmentId.make(`held-${index}`),
      name: `held-${index}.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
    }));
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {})
      .given((model) => ({ ...model, attachments: held }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("notices");
    s.loaded("catalog", MEMORY_COMPOSER_CATALOG);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(
      ComposerMessage.ChoseFiles({
        files: [
          new File([new Uint8Array(MAX_COMPRESSIBLE_SOURCE_BYTES + 1)], "huge.png", {
            type: "image/png",
          }),
          new File(["notes"], "notes.txt", { type: "text/plain" }),
        ],
      }),
    );
    assert.deepStrictEqual(
      s.current.model.pending.map((entry) => entry.file.name),
      ["notes.txt"],
    );
  });
});

describe("Composer send", () => {
  // Story.explore can't seed shared state, which the draft's review comments are, so the send's
  // two outcomes are walked as explicit stories.
  const started = () => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    return s;
  };
  const failSend = (s: ReturnType<typeof started>, text: string) =>
    s.send(ComposerMessage.FailedSend({ message: "offline", text, attachments: [], previews: {} }));

  it("`/side` opens the side chat it started in the thread's right panel, as apps/web", () => {
    const s = started();
    s.send(ComposerMessage.UpdatedDraft({ value: "/side what is this" })).keepPending(
      "serverConfig",
    );
    s.send(ComposerMessage.PressedSend({ alternate: false }));
    assert.isTrue(
      s.current.pending.some((pending) => pending.command.name === "t3/ComposerStartSideChat"),
    );
    for (const pending of s.current.pending) s.keepPending(pending.command);
    const sideChat = ThreadId.make("thread-side-1");
    s.send(ComposerMessage.SucceededStartSideChat({ threadId: sideChat })).emitted(
      ComposerEvents.StartedSideChat({ threadId: sideChat }),
    );
    // apps/web keeps the parent thread on screen; the side chat is a tab beside it.
    assert.isFalse(
      s.current.pending.some((pending) => pending.command.name === "effect/ui/Router/Push"),
    );
  });

  it("Mod+Enter sends and asks for the sidebar's next thread (#49032)", () => {
    const s = started();
    s.send(ComposerMessage.UpdatedDraft({ value: "Ship it" }));
    s.send(ComposerMessage.PressedSendKey({ alternate: false, variant: "next" }));
    const seq = s.current.model.pendingSend?.seq ?? 0;
    s.send(ComposerMessage.ReceivedPromptToSend({ seq, value: "Ship it", cursor: 7 })).emitted(
      ComposerEvents.SentPrompt(),
      ComposerEvents.RequestedNextThread(),
    );
  });

  it("a sent message keeps the indentation of its first line (#49803)", () => {
    const s = started();
    s.send(ComposerMessage.UpdatedDraft({ value: "\n    if (ready) {\n      ship();\n    }\n" }));
    s.send(ComposerMessage.PressedSend({ alternate: false })).emitted(ComposerEvents.SentPrompt());
    const send = s.current.pending.find(
      (pending) => pending.command.name === "t3/ComposerSendPrompt",
    );
    assert.deepNestedInclude(send?.command.args, {
      "input.text": "    if (ready) {\n      ship();\n    }",
    });
  });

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

  it("a failed send comes back after what was typed since, attachments too, as apps/web", () => {
    const s = started();
    s.send(ComposerMessage.UpdatedDraft({ value: "Ship it" }));
    s.send(ComposerMessage.PressedSend({ alternate: false })).emitted(ComposerEvents.SentPrompt());
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(ComposerMessage.UpdatedDraft({ value: "And the tests" }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    const screenshot = {
      type: "image" as const,
      id: ChatAttachmentId.make("att-shot"),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 10,
    };
    s.send(
      ComposerMessage.FailedSend({
        message: "offline",
        text: "Ship it",
        attachments: [screenshot],
        previews: { "att-shot": "data:image/webp;base64,AA==" },
      }),
    );
    assert.strictEqual(s.current.model.draft, "And the tests\n\nShip it");
    assert.deepStrictEqual(s.current.model.attachments, [screenshot]);
    assert.strictEqual(s.current.model.uploadError, "offline");
  });
});

it("a recalled prompt brings back the threads it linked", () => {
  const linked = { threadId: ThreadId.make("thread-2"), title: "Fix the build" };
  const s = Story.start(ComposerNoDeps, {
    ...props,
    promptHistory: ["Compare with @thread", "Ship it"],
    promptHistoryMentions: [[linked], []],
  })
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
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
  assert.strictEqual(s.current.model.draft, "Compare with @thread ");
  assert.deepStrictEqual(s.current.model.threadMentions, [linked]);
});

it("one ArrowUp loads at most one earlier page of prompt history", () => {
  const s = Story.start(ComposerNoDeps, {
    ...props,
    promptHistory: [],
    promptHistoryEarlier: "page-1",
  })
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  s.send(ComposerMessage.PressedHistoryKey({ direction: "back" })).emitted(
    ComposerEvents.RequestedEarlierPrompts(),
  );
  // An agent-started page holds no typed prompt, only a cursor further back.
  s.props((current) => ({ ...current, promptHistoryEarlier: "page-2" }));
  s.send(ComposerMessage.ReceivedEarlierPrompts());
  assert.isNull(s.current.model.historyLoading);
  assert.notInclude(s.subscriptions.join(), "earlier-prompts");
});

it("a recalled message ending in a file chip gets the space that keeps it a chip", () => {
  const s = Story.start(ComposerNoDeps, {
    ...props,
    promptHistory: ["Check @README.md"],
  })
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  s.send(ComposerMessage.PressedHistoryKey({ direction: "back" }));
  assert.strictEqual(s.current.model.draft, "Check @README.md ");
});

it.effect("a desktop capture keeps its window details once its upload lands", () =>
  Effect.sync(() => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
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

const startAsked = () => {
  const s = Story.start(ComposerNoDeps, { ...props, pendingQuestion })
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  return s.send(ComposerMessage.ArrivedQuestion({ requestId }));
};

describe("Composer question", () => {
  it("takes back the answers given before it was here", () => {
    const typed = startAsked();
    typed.send(ComposerMessage.EditedPrompt({ value: "MySQL", cursor: 5, textChanged: true }));
    assert.isDefined(
      typed.current.subscriptions().find((entry) => entry.includes("question-draft")),
    );
    const stored = withQuestionDraft({}, pendingQuestion, typed.current.model.questionDraft);

    const back = Story.start(ComposerNoDeps, { ...props, pendingQuestion })
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of back.current.pending) back.keepPending(pending.command);
    back.keepPending("settings").keepPending("catalog").keepPending("notices");
    back.send(ComposerMessage.ArrivedQuestion({ requestId, stored: stored[requestId]!.draft! }));
    assert.strictEqual(back.current.model.questionDraft?.answers["db"]?.customAnswer, "MySQL");
  });

  it.effect("keeps a late transcript for a question until the question is answered", () =>
    Effect.gen(function* () {
      const key = threadKey({ environmentId: memoryEnvironmentId, threadId: props.threadId });
      const registry = yield* AtomRegistry.AtomRegistry;
      const drafts = PendingQuestionDrafts.family(key);
      // As the composer's save subscription does while the question is open.
      registry.update(drafts, (stored) => withQuestionDraft(stored, pendingQuestion, null));
      // The suggested answer is empty, so the transcript is the whole answer.
      assert.isTrue(yield* addQuestionTranscript(key, requestId, "db", "Postgres"));
      assert.isTrue(yield* addQuestionTranscript(key, requestId, "db", "please"));
      assert.strictEqual(
        registry.get(drafts)[requestId]?.draft?.answers["db"]?.customAnswer,
        "Postgres please",
      );

      const announce = makeThreadRequestsResolvedAnnouncer(memoryEnvironmentId, props.threadId);
      announce([{ id: requestId, status: "pending" }]);
      assert.isDefined(registry.get(drafts)[requestId]);
      announce([{ id: requestId, status: "resolved" }]);
      assert.deepStrictEqual(registry.get(drafts), {});
      assert.isFalse(yield* addQuestionTranscript(key, requestId, "db", "late"));
    }).pipe(Effect.provide(AtomRegistry.layer)),
  );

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
        attachments: {},
      }),
    );
  });

  it("an option picked from the focused options keeps focus on the next question's options, as apps/web (#34637)", () => {
    const s = startAsked();
    const focusCommands = () =>
      s.current.pending.filter((pending) => pending.command.name === "HtmlCommand.focus").length;
    s.send(ComposerMessage.FocusedQuestionOptions()).send(
      ComposerMessage.PickedQuestionOption({ value: "SQLite" }),
    );
    for (const pending of s.current.pending) s.keepPending(pending.command);
    const before = focusCommands();
    s.send(ComposerMessage.ElapsedOptionPause({ requestId, questionId: "db" }));
    assert.strictEqual(s.current.model.questionDraft?.index, 1);
    assert.strictEqual(focusCommands(), before + 1);
  });

  it("a dropped thread and an @-picked one go in the answer as chips, and reach the agent as links, as apps/web", () => {
    const dropped = { threadId: ThreadId.make("thread-notes"), title: "Release notes" };
    const picked = { threadId: ThreadId.make("thread-relay"), title: "Relay fix" };
    const chip = (mention: typeof dropped) =>
      formatComposerContextReference(
        threadContextRecord(
          { environmentId: memoryEnvironmentId, threadId: mention.threadId },
          mention.title,
        ),
      );
    const link = (mention: typeof dropped) =>
      formatThreadLink(
        { environmentId: memoryEnvironmentId, threadId: mention.threadId },
        mention.title,
      );
    const answer = (step: ReturnType<typeof startAsked>) =>
      step.current.model.questionDraft?.answers.db?.customAnswer ?? "";
    const keepAll = (step: ReturnType<typeof startAsked>) => {
      for (const pending of step.current.pending) step.keepPending(pending.command);
    };

    const s = startAsked();
    s.send(ComposerMessage.EditedPrompt({ value: "See", cursor: 3, textChanged: true }));
    keepAll(s);
    s.send(ComposerMessage.ResolvedDroppedThreads({ mentions: [dropped], imports: [] }));
    keepAll(s);
    assert.strictEqual(answer(s), `See ${chip(dropped)} `);
    assert.strictEqual(s.current.model.draft, "");

    // The answer's `@` searches threads as the prompt's does, and the pick goes in the answer.
    const typed = `${answer(s)}and @rel`;
    s.send(ComposerMessage.EditedPrompt({ value: typed, cursor: typed.length, textChanged: true }));
    assert.isDefined(
      s.current.pending.find((pending) => pending.command.name === "t3/ComposerSearchThreads"),
    );
    keepAll(s);
    s.send(
      ComposerMessage.SucceededSearchThreads({ query: "rel", threads: [picked], projects: [] }),
    ).send(ComposerMessage.PickedMenuItem({ id: `thread:${picked.threadId}` }));
    keepAll(s);
    assert.strictEqual(answer(s), `See ${chip(dropped)} and ${chip(picked)} `);

    s.send(ComposerMessage.PressedSend({ alternate: false }));
    keepAll(s);
    s.send(ComposerMessage.PickedQuestionOption({ value: "unit" }))
      .send(ComposerMessage.PressedSend({ alternate: false }))
      .emitted(
        ComposerEvents.AnsweredQuestion({
          requestId,
          answers: { db: `See ${link(dropped)} and ${link(picked)}`, tests: ["unit"] },
          attachments: {},
        }),
      );
  });

  it("a question's files upload apart from the draft and go with its answer", () => {
    const s = startAsked().loaded("catalog", MEMORY_COMPOSER_CATALOG);
    s.send(ComposerMessage.ChoseFiles({ files: [new File(["hi"], "schema.sql")] }));
    assert.lengthOf(s.current.model.pending, 0);
    const [staged] = s.current.model.questionAttachments;
    assert.isDefined(staged);
    assert.deepInclude(staged, { questionId: "db", status: "uploading" });
    const upload = s.current.pending.find(
      (pending) => pending.command.name === "t3/ComposerUploadFile",
    );
    assert.deepInclude(upload?.command.args, { pendingId: staged.id });
    for (const pending of s.current.pending) s.keepPending(pending.command);
    // An option replaces the typed answer and sets its files aside, so they go with typed text.
    s.send(ComposerMessage.EditedPrompt({ value: "MySQL", cursor: 5, textChanged: true }));
    s.send(ComposerMessage.PressedSendKey({ alternate: false }));
    const seq = s.current.model.pendingSend?.seq ?? 0;
    s.send(ComposerMessage.ReceivedPromptToSend({ seq, value: "MySQL", cursor: 5 }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(ComposerMessage.PickedQuestionOption({ value: "unit" })).send(
      ComposerMessage.PressedSend({ alternate: false }),
    );
    // apps/web holds the answer until its files have uploaded.
    assert.strictEqual(
      s.current.model.uploadError,
      "Wait for attachments to finish uploading, or remove failed uploads.",
    );
    const attachment = {
      type: "file" as const,
      id: ChatAttachmentId.make("att-schema"),
      name: "schema.sql",
      mimeType: "application/sql",
      sizeBytes: 2,
    };
    s.send(
      ComposerMessage.SucceededUploadFile({ attachment, previewUrl: null, pendingId: staged.id }),
    );
    assert.lengthOf(s.current.model.attachments, 0);
    s.send(ComposerMessage.PressedSend({ alternate: false })).emitted(
      ComposerEvents.AnsweredQuestion({
        requestId,
        answers: { db: "MySQL", tests: ["unit"] },
        attachments: { db: [attachment] },
      }),
    );
  });

  it("refuses files while the question cannot take them, as apps/web", () => {
    const refused = Toast.add({
      id: "composer-question-attachments",
      variant: "error",
      title: "This question cannot accept attachments.",
    });
    // The server's config, which says whether answers take files, has not arrived.
    const unknown = startAsked();
    unknown
      .send(ComposerMessage.ChoseFiles({ files: [new File(["hi"], "notes.txt")] }))
      .sent(Toast.Owner, refused);
    assert.lengthOf(unknown.current.model.questionAttachments, 0);
    assert.lengthOf(unknown.current.model.pending, 0);

    const choiceOnly = Story.start(ComposerNoDeps, {
      ...props,
      pendingQuestion: {
        ...pendingQuestion,
        questions: pendingQuestion.questions.map((question) => ({
          ...question,
          allowCustomAnswer: false,
        })),
      },
    }).shared(DraftReviewComments, []);
    for (const pending of choiceOnly.current.pending) choiceOnly.keepPending(pending.command);
    choiceOnly.keepPending("settings").keepPending("notices");
    choiceOnly
      .loaded("catalog", MEMORY_COMPOSER_CATALOG)
      .send(ComposerMessage.ArrivedQuestion({ requestId }))
      .send(ComposerMessage.ChoseFiles({ files: [new File(["hi"], "notes.txt")] }))
      .sent(Toast.Owner, refused);
    assert.lengthOf(choiceOnly.current.model.questionAttachments, 0);
  });

  it("takes a typed answer from the prompt, leaving the thread's draft alone", () => {
    const s = startAsked();
    s.send(ComposerMessage.EditedPrompt({ value: "MySQL", cursor: 5, textChanged: true }));
    assert.strictEqual(s.current.model.draft, "");
    // The send key asks the editor for what it shows, which answers with the typed text.
    s.send(ComposerMessage.PressedSendKey({ alternate: false }));
    const seq = s.current.model.pendingSend?.seq ?? 0;
    s.send(ComposerMessage.ReceivedPromptToSend({ seq, value: "MySQL", cursor: 5 }));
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

  it("undoing an option back to the typed text takes that text out of the draft again", () => {
    const s = startAsked();
    s.send(ComposerMessage.EditedPrompt({ value: "Maybe both?", cursor: 11, textChanged: true }));
    s.send(ComposerMessage.PickedQuestionOption({ value: "Postgres" })).sent(
      Toast.ScopedOwner,
      Toast.addScoped(threadScope, {
        id: "composer-question-set-aside",
        variant: "info",
        title: "Your typed text was set aside",
        description: "It will be back in the composer once the question is answered.",
      }),
    );
    for (const pending of s.current.pending) s.keepPending(pending.command);
    // The editor's undo brings the typed answer back.
    s.send(ComposerMessage.EditedPrompt({ value: "Maybe both?", cursor: 11, textChanged: true }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    assert.strictEqual(s.current.model.draft, "");
    assert.strictEqual(s.current.model.questionDraft?.answers["db"]?.customAnswer, "Maybe both?");
  });

  it("an option picked over typed text sets the answer's files aside with it, as apps/web", () => {
    const s = startAsked().loaded("catalog", MEMORY_COMPOSER_CATALOG);
    const settle = () => {
      for (const pending of s.current.pending) s.keepPending(pending.command);
    };
    s.send(ComposerMessage.EditedPrompt({ value: "Maybe this", cursor: 10, textChanged: true }));
    s.send(ComposerMessage.ChoseFiles({ files: [new File(["hi"], "shade.sql")] }));
    const [staged] = s.current.model.questionAttachments;
    assert.isDefined(staged);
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
    settle();
    assert.lengthOf(s.current.model.questionAttachments, 0);
    const attachment = {
      type: "file" as const,
      id: ChatAttachmentId.make("att-shade"),
      name: "shade.sql",
      mimeType: "application/sql",
      sizeBytes: 2,
    };
    // It was still uploading, so it lands in the thread's draft.
    s.send(
      ComposerMessage.SucceededUploadFile({ attachment, previewUrl: null, pendingId: staged.id }),
    );
    settle();
    assert.strictEqual(s.current.model.draft, "Maybe this");
    assert.deepStrictEqual(s.current.model.attachments, [attachment]);

    // The editor's undo brings the typed answer back, and its file with it.
    s.send(ComposerMessage.EditedPrompt({ value: "Maybe this", cursor: 10, textChanged: true }));
    settle();
    assert.lengthOf(s.current.model.attachments, 0);
    assert.deepInclude(s.current.model.questionAttachments[0], {
      id: staged.id,
      questionId: "db",
      status: "ready",
      uploaded: attachment,
    });
  });

  it("an option picked over an image-only answer sets the image aside (#49517)", () => {
    const s = startAsked().loaded("catalog", MEMORY_COMPOSER_CATALOG);
    s.send(ComposerMessage.ChoseFiles({ files: [new File(["hi"], "shade.sql")] }));
    const [staged] = s.current.model.questionAttachments;
    assert.isDefined(staged);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(ComposerMessage.PickedQuestionOption({ value: "Postgres" }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    assert.lengthOf(s.current.model.questionAttachments, 0);
    assert.deepStrictEqual(
      s.current.model.pending.map((entry) => entry.id),
      [staged.id],
    );
    assert.deepStrictEqual(s.current.model.questionDraft?.answers["db"]?.selectedOptionValues, [
      "Postgres",
    ]);
  });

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

  it("dictating while a question is open fills its answer, not the thread's draft", () => {
    const s = startAsked();
    const settle = () => {
      for (const pending of s.current.pending) s.keepPending(pending.command);
    };
    s.send(ComposerMessage.CompletedLoadComposerState({ draft: null, stash: [] })).send(
      ComposerMessage.ChangedVoiceDestination({ available: true, noDestination: false }),
    );
    settle();
    s.send(ComposerMessage.EditedPrompt({ value: "Use", cursor: 3, textChanged: true }));
    s.send(ComposerMessage.PressedVoice());
    settle();
    s.send(ComposerMessage.StartedVoice()).send(ComposerMessage.PressedVoice());
    settle();
    s.send(ComposerMessage.SucceededStopVoice({ text: "MySQL", cleanUp: false }));
    assert.strictEqual(s.current.model.questionDraft?.answers["db"]?.customAnswer, "Use MySQL");
    assert.strictEqual(s.current.model.draft, "");
  });

  it("a question's dictation fills the answer it started on after the card moves on, as apps/web", () => {
    const s = startAsked();
    const settle = () => {
      for (const pending of s.current.pending) s.keepPending(pending.command);
    };
    s.send(ComposerMessage.CompletedLoadComposerState({ draft: null, stash: [] })).send(
      ComposerMessage.ChangedVoiceDestination({ available: true, noDestination: false }),
    );
    settle();
    s.send(ComposerMessage.EditedPrompt({ value: "Use", cursor: 3, textChanged: true }));
    s.send(ComposerMessage.PressedVoice());
    settle();
    s.send(ComposerMessage.StartedVoice());
    s.send(ComposerMessage.PressedSend({ alternate: false }));
    assert.strictEqual(s.current.model.questionDraft?.index, 1);
    s.send(ComposerMessage.PickedQuestionOption({ value: "unit" }));
    // The answers wait for the first question's transcript.
    s.send(ComposerMessage.PressedSend({ alternate: false }));
    assert.deepStrictEqual(s.current.emitted, []);
    s.send(ComposerMessage.PressedFinishVoice());
    settle();
    s.send(ComposerMessage.SucceededStopVoice({ text: "MySQL", cleanUp: false }));
    assert.strictEqual(s.current.model.questionDraft?.answers["db"]?.customAnswer, "Use MySQL");
    assert.deepStrictEqual(s.current.model.questionDraft?.answers["tests"], {
      selectedOptionValues: ["unit"],
      customAnswer: "",
    });
    assert.strictEqual(s.current.model.questionDraft?.index, 1);
  });

  it("a question that arrives while the user types waits until typing pauses", () => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.send(ComposerMessage.EditedPrompt({ value: "Ship", cursor: 4, textChanged: true }))
      .props({ ...props, pendingQuestion })
      .send(ComposerMessage.ArrivedQuestion({ requestId }))
      // The next keys still go to the draft, not to the question's answer.
      .send(ComposerMessage.EditedPrompt({ value: "Ship it", cursor: 7, textChanged: true }));
    assert.strictEqual(s.current.model.draft, "Ship it");
    assert.strictEqual(s.current.model.questionDraft, null);
    s.send(ComposerMessage.ElapsedTypingIdle());
    assert.strictEqual(s.current.model.shownQuestion, requestId);
  });

  it("a quote cited while a choice-only question is open is refused with a toast", () => {
    const choiceOnly: PendingQuestion = {
      ...pendingQuestion,
      questions: pendingQuestion.questions.map((question) => ({
        ...question,
        allowCustomAnswer: false,
      })),
    };
    const s = Story.start(ComposerNoDeps, { ...props, pendingQuestion: choiceOnly }).shared(
      DraftReviewComments,
      [],
    );
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.send(ComposerMessage.ArrivedQuestion({ requestId }))
      .send(
        ComposerMessage.ReceivedCitation({
          citation: {
            version: 1,
            environmentId: memoryEnvironmentId,
            threadId: ThreadId.make("thread-1"),
            messageId: MessageId.make("msg-answer"),
            text: "clamp",
            start: 6,
            end: 11,
            prefix: "Added ",
            suffix: ".",
          },
        }),
      )
      .sent(
        Toast.Owner,
        Toast.add({
          id: "composer-not-ready",
          variant: "warning",
          title: "The composer is not ready",
          description:
            "Try citing the selection after the connection or pending input is resolved.",
        }),
      );
    assert.strictEqual(s.current.model.draft, "");
  });

  it("dismisses a dismissible question without an answer", () => {
    const s = startAsked();
    s.send(ComposerMessage.PressedDismissQuestion());
    s.emitted(ComposerEvents.DismissedQuestion({ requestId }));
  });
});

it("a model picked in a thread's composer becomes the sticky model new drafts start on", () => {
  const s = Story.start(ComposerNoDeps, props)
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  s.send(
    ComposerMessage.PickedModel({ provider: ProviderInstanceId.make("claude"), model: "opus" }),
  );
  const saved = s.current.pending.find((pending) => pending.command.name === "PersistStoredValue");
  assert.deepStrictEqual(saved?.command.args, {
    key: "t3code.effect.composer.stickyModel",
    value: JSON.stringify({ provider: "claude", model: "opus" }),
  });
  s.emitted(
    ComposerEvents.SelectedModel({ provider: ProviderInstanceId.make("claude"), model: "opus" }),
  );
});

describe("Composer linked prompt", () => {
  // The id names the thread, so App's Replace draft action knows where to place the prompt.
  const linkedPromptReadyId = `composer-linked-prompt-ready:${threadScope}`;
  const start = () => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of s.current.pending) s.keepPending(pending.command);
    return s.keepPending("settings").keepPending("catalog").keepPending("notices");
  };
  const settle = (s: ReturnType<typeof start>) => {
    for (const pending of s.current.pending) s.keepPending(pending.command);
    return s;
  };

  it("fills an empty draft, warning first about the hidden characters it lost", () => {
    const s = start().send(
      ComposerMessage.ReceivedPlacePromptRequest({
        seq: 1,
        text: "Review the diff",
        hiddenCharacters: 2,
        replace: false,
      }),
    );
    s.sent(
      Toast.Owner,
      Toast.add({
        id: "composer-linked-prompt-hidden",
        variant: "warning",
        title: "This prompt had hidden characters, it may be malicious",
        description: "T3 Code removed 2 hidden characters. Read the prompt before you send it.",
        timeout: 0,
      }),
    )
      .sent(Toast.Owner, Toast.close(linkedPromptReadyId))
      .sent(
        Toast.Owner,
        Toast.add({
          id: "composer-linked-prompt-added",
          variant: "info",
          title: "Prompt added from a link",
          description: "Read it before you send.",
        }),
      )
      .emitted(ComposerEvents.HandledRequest({ seq: 1 }));
    settle(s);
    assert.strictEqual(s.current.model.draft, "Review the diff");
  });

  it("asks before replacing a draft, and its Replace action places the prompt", () => {
    const s = start().send(ComposerMessage.UpdatedDraft({ value: "My notes" }));
    settle(s);
    s.send(
      ComposerMessage.ReceivedPlacePromptRequest({
        seq: 1,
        text: "Review the diff",
        hiddenCharacters: 0,
        replace: false,
      }),
    )
      .sent(
        Toast.Owner,
        Toast.add({
          id: linkedPromptReadyId,
          variant: "info",
          title: "Linked prompt ready",
          description: "This thread already has a draft. Replace it with the linked prompt?",
          timeout: 0,
        }),
      )
      .emitted(ComposerEvents.HandledRequest({ seq: 1 }));
    assert.strictEqual(s.current.model.draft, "My notes");
    s.send(
      ComposerMessage.ReceivedPlacePromptRequest({
        seq: 2,
        text: "Review the diff",
        hiddenCharacters: 0,
        replace: true,
      }),
    )
      .sent(Toast.Owner, Toast.close(linkedPromptReadyId))
      .sent(
        Toast.Owner,
        Toast.add({
          id: "composer-linked-prompt-added",
          variant: "info",
          title: "Prompt added from a link",
          description: "Read it before you send.",
        }),
      )
      .emitted(ComposerEvents.HandledRequest({ seq: 2 }));
    settle(s);
    assert.strictEqual(s.current.model.draft, "Review the diff");
  });

  it("asks before replacing an image-only draft, and its Replace clears the image", () => {
    const s = start().send(
      ComposerMessage.SucceededUploadFile({
        attachment: {
          type: "image",
          id: ChatAttachmentId.make("upload-shot"),
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 4,
          environmentId: memoryEnvironmentId,
        },
        previewUrl: null,
      }),
    );
    settle(s);
    s.send(
      ComposerMessage.ReceivedPlacePromptRequest({
        seq: 1,
        text: "Review the diff",
        hiddenCharacters: 0,
        replace: false,
      }),
    )
      .sent(
        Toast.Owner,
        Toast.add({
          id: linkedPromptReadyId,
          variant: "info",
          title: "Linked prompt ready",
          description: "This thread already has a draft. Replace it with the linked prompt?",
          timeout: 0,
        }),
      )
      .emitted(ComposerEvents.HandledRequest({ seq: 1 }));
    settle(s);
    s.send(
      ComposerMessage.ReceivedPlacePromptRequest({
        seq: 2,
        text: "Review the diff",
        hiddenCharacters: 0,
        replace: true,
      }),
    )
      .sent(Toast.Owner, Toast.close(linkedPromptReadyId))
      .sent(
        Toast.Owner,
        Toast.add({
          id: "composer-linked-prompt-added",
          variant: "info",
          title: "Prompt added from a link",
          description: "Read it before you send.",
        }),
      )
      .emitted(ComposerEvents.HandledRequest({ seq: 2 }));
    settle(s);
    assert.strictEqual(s.current.model.draft, "Review the diff");
    assert.lengthOf(s.current.model.attachments, 0);
  });

  it("a link that failed to open says why and leaves the draft", () => {
    const s = start().send(
      ComposerMessage.ReceivedLinkedPromptFailure({ seq: 1, message: "The link expired." }),
    );
    s.sent(
      Toast.Owner,
      Toast.add({
        id: "composer-linked-prompt-failed",
        variant: "error",
        title: "Could not open the linked prompt",
        description: "The link expired.",
      }),
    ).emitted(ComposerEvents.HandledRequest({ seq: 1 }));
    assert.strictEqual(s.current.model.draft, "");
  });
});

it("the queue's Cancel ends a queued-message edit and brings the draft back", () => {
  const s = Story.start(ComposerNoDeps, props)
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  s.send(ComposerMessage.UpdatedDraft({ value: "My draft" }));
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(
    ComposerMessage.ReceivedReplaceRequest({
      seq: 1,
      id: "run-1",
      text: "Queued text",
      attachments: null,
      previews: {},
    }),
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.emitted(ComposerEvents.HandledRequest({ seq: 1 }));
  s.send(ComposerMessage.ReceivedCancelReplacementRequest({ seq: 2 }));
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.emitted(
    ComposerEvents.CancelledReplacement({ id: "run-1" }),
    ComposerEvents.HandledRequest({ seq: 2 }),
  );
  assert.strictEqual(s.current.model.draft, "My draft");
});

it("a draft's send while images upload is held until they land, and an edit cancels it", () => {
  const s = Story.start(ComposerNoDeps, { ...props, sendsDirectly: false })
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  s.given({ ...s.current.model, draft: "Look at this", uploading: 1 });
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  s.send(ComposerMessage.PressedSend({ alternate: false }));
  assert.isTrue(s.current.model.sendAfterUpload);
  assert.strictEqual(s.current.model.draft, "Look at this");
  s.send(ComposerMessage.EditedPrompt({ value: "Look at these", cursor: 13, textChanged: true }));
  for (const pending of s.current.pending) s.keepPending(pending.command);
  assert.isFalse(s.current.model.sendAfterUpload);
});

describe("Composer attachments", () => {
  const started = (overrides: Partial<ComposerProps> = {}) => {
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
  const settle = (s: ReturnType<typeof started>) => {
    for (const pending of s.current.pending) s.keepPending(pending.command);
  };
  const pendingNamed = (s: ReturnType<typeof started>, name: string) =>
    s.current.pending.filter((pending) => pending.command.name === name);
  const landed = {
    type: "image" as const,
    id: ChatAttachmentId.make("att-landed"),
    name: "shot.png",
    mimeType: "image/png",
    sizeBytes: 4,
  };

  it("an open permissions picker asks which modes the folder rules out, and lists them unavailable", () => {
    const s = started({ runtimeMode: "approval-required" }).loaded(
      "catalog",
      MEMORY_COMPOSER_CATALOG,
    );
    const limitsArgs = () =>
      s.current.queryInfo().find((info) => info.name === "runtimeModeLimits")?.args;
    assert.isUndefined(limitsArgs());
    s.send(ComposerMessage.RequestedOpenPanel({ panel: "runtime" }));
    settle(s);
    assert.deepStrictEqual(limitsArgs(), {
      environmentId: props.environmentId,
      instanceId: props.provider,
      cwd: props.cwd,
    });
    s.loaded("runtimeModeLimits", [{ mode: "auto", reason: "user-settings" }]);
    assert.deepStrictEqual(
      permissionItems(mSource, ["approval-required", "auto"], "approval-required", {
        auto: "Your Claude settings turn auto mode off.",
      }).map((item) => item.disabled ?? false),
      [false, true],
    );
  });

  it("in full access, a file the server cannot take goes in as its local path (#49745)", () => {
    const bitmap = () => new File(["log"], "scan.log", { type: "text/plain" });
    const noFiles = { ...MEMORY_COMPOSER_CATALOG, fileAttachmentMaxBytes: null };
    const full = started({ runtimeMode: "full-access" })
      .loaded("catalog", noFiles)
      .loaded("runtimeModeLimits", []);
    full.send(ComposerMessage.UpdatedDraft({ value: "See and" }));
    settle(full);
    // apps/web inserts at the caret, a space on each side of the path.
    full.send(ComposerMessage.EditedPrompt({ value: "See and", cursor: 3, textChanged: false }));
    full.send(ComposerMessage.ChoseFiles({ files: [bitmap()] }));
    const [resolve] = pendingNamed(full, "t3/ComposerResolveLocalFilePaths");
    assert.deepNestedInclude(resolve?.command.args, { "files[0].name": "scan.log" });
    assert.isNull(full.current.model.uploadError);
    full.resolve(
      ResolveLocalFilePaths,
      ComposerMessage.ResolvedLocalFilePaths({
        paths: ["/Users/me/scan.log"],
        errors: [],
        uploads: [],
      }),
    );
    settle(full);
    assert.strictEqual(full.current.model.draft, "See [scan.log](/Users/me/scan.log) and");

    const asked = started({ runtimeMode: "approval-required" }).loaded("catalog", noFiles);
    asked.send(ComposerMessage.ChoseFiles({ files: [bitmap()] }));
    assert.lengthOf(pendingNamed(asked, "t3/ComposerResolveLocalFilePaths"), 0);
    assert.match(asked.current.model.uploadError ?? "", /does not support file attachments/);

    // apps/web: a provider that cannot run full access in this folder takes no path either.
    const limited = started({ runtimeMode: "full-access" })
      .loaded("catalog", noFiles)
      .loaded("runtimeModeLimits", [{ mode: "full-access", reason: "managed-settings" }]);
    limited.send(ComposerMessage.ChoseFiles({ files: [bitmap()] }));
    assert.lengthOf(pendingNamed(limited, "t3/ComposerResolveLocalFilePaths"), 0);
    assert.match(limited.current.model.uploadError ?? "", /does not support file attachments/);
  });

  it("in full access, a file past the usual cap goes in by path where the disk is shared, and uploads otherwise, as apps/web (#51627)", () => {
    const direct = { ...MEMORY_COMPOSER_CATALOG, fileAttachmentMaxBytes: 2 * 1024 ** 3 };
    const big = new File([new Uint8Array(PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1)], "dump.bin");
    const s = started({ runtimeMode: "full-access" })
      .loaded("catalog", direct)
      .loaded("runtimeModeLimits", []);
    s.send(ComposerMessage.ChoseFiles({ files: [big] }));
    const [resolve] = pendingNamed(s, "t3/ComposerResolveLocalFilePaths");
    assert.deepNestedInclude(resolve?.command.args, { "uploads[0]": true });
    assert.lengthOf(s.current.model.pending, 0);
    s.resolve(
      ResolveLocalFilePaths,
      ComposerMessage.ResolvedLocalFilePaths({ paths: [], errors: [], uploads: [big] }),
    );
    assert.lengthOf(s.current.model.pending, 1);
    assert.isNull(s.current.model.uploadError);
    assert.lengthOf(pendingNamed(s, "t3/ComposerResolveLocalFilePaths"), 0);
  });

  it("in full access, a local path replaces the selected text", () => {
    const noFiles = { ...MEMORY_COMPOSER_CATALOG, fileAttachmentMaxBytes: null };
    const s = started({ runtimeMode: "full-access" })
      .loaded("catalog", noFiles)
      .loaded("runtimeModeLimits", []);
    s.send(ComposerMessage.UpdatedDraft({ value: "See this and" }));
    settle(s);
    s.send(
      ComposerMessage.EditedPrompt({
        value: "See this and",
        cursor: 4,
        selectionEnd: 8,
        textChanged: false,
      }),
    );
    s.send(
      ComposerMessage.ChoseFiles({
        files: [new File(["log"], "scan.log", { type: "text/plain" })],
      }),
    );
    s.resolve(
      ResolveLocalFilePaths,
      ComposerMessage.ResolvedLocalFilePaths({
        paths: ["/Users/me/scan.log"],
        errors: [],
        uploads: [],
      }),
    );
    settle(s);
    assert.strictEqual(s.current.model.draft, "See [scan.log](/Users/me/scan.log) and");
  });

  it("in full access, a file an answer cannot take goes into the answer as its path (#49745)", () => {
    const noFiles = { ...MEMORY_COMPOSER_CATALOG, fileAttachmentMaxBytes: null };
    const s = Story.start(ComposerNoDeps, { ...props, pendingQuestion, runtimeMode: "full-access" })
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    settle(s);
    s.keepPending("settings").keepPending("notices");
    s.loaded("catalog", noFiles).loaded("runtimeModeLimits", []);
    s.send(ComposerMessage.ArrivedQuestion({ requestId }));
    s.send(ComposerMessage.ChoseFiles({ files: [new File(["log"], "scan.log")] }));
    assert.lengthOf(s.current.model.questionAttachments, 0);
    s.resolve(
      ResolveLocalFilePaths,
      ComposerMessage.ResolvedLocalFilePaths({
        paths: ["/Users/me/scan.log"],
        errors: [],
        uploads: [],
      }),
    );
    settle(s);
    assert.strictEqual(s.current.model.draft, "");
    assert.strictEqual(
      s.current.model.questionDraft?.answers["db"]?.customAnswer,
      "[scan.log](/Users/me/scan.log) ",
    );
  });

  it("an empty image is refused without a broken tile", () => {
    const s = started();
    s.send(
      ComposerMessage.ChoseFiles({ files: [new File([], "empty.png", { type: "image/png" })] }),
    );
    assert.lengthOf(s.current.model.pending, 0);
    assert.lengthOf(pendingNamed(s, "t3/ComposerUploadFile"), 0);
    assert.strictEqual(s.current.model.uploadError, "'empty.png' could not be read as an image.");
  });

  it("a send retries a failed upload once, then keeps the draft until it is retried or removed", () => {
    const s = started();
    s.send(ComposerMessage.UpdatedDraft({ value: "See notes" }));
    s.send(ComposerMessage.ChoseFiles({ files: [new File(["hi"], "notes.txt")] }));
    const id = s.current.model.pending[0]!.id;
    settle(s);
    s.send(ComposerMessage.FailedUploadFile({ message: "Upload failed", pendingId: id }));
    const uploads = pendingNamed(s, "t3/ComposerUploadFile").length;
    s.send(ComposerMessage.PressedSend({ alternate: false }));
    assert.lengthOf(pendingNamed(s, "t3/ComposerUploadFile"), uploads + 1);
    settle(s);
    s.send(ComposerMessage.FailedUploadFile({ message: "Upload failed", pendingId: id }));
    assert.lengthOf(pendingNamed(s, "t3/ComposerSendPrompt"), 0);
    assert.isTrue(s.current.model.draft.startsWith("See notes"));
    assert.isFalse(s.current.model.sendAfterUpload);
    assert.strictEqual(
      s.current.model.uploadError,
      "Retry or remove failed uploads before sending.",
    );
  });

  it("a thread's send while a file uploads clears the draft and goes once the file lands", () => {
    const s = started();
    s.send(ComposerMessage.UpdatedDraft({ value: "Ship it" }));
    s.send(ComposerMessage.ChoseFiles({ files: [new File(["hi"], "notes.txt")] }));
    const staged = s.current.model.pending[0]!;
    settle(s);
    s.send(ComposerMessage.PressedSend({ alternate: false })).emitted(ComposerEvents.SentPrompt());
    // apps/web's held send: the composer is free at once, and the queue carries the file.
    assert.strictEqual(s.current.model.draft, "");
    assert.lengthOf(s.current.model.pending, 0);
    const [send] = pendingNamed(s, "t3/ComposerSendPrompt");
    const args = send?.command.args as {
      readonly waitFor?: ReadonlyArray<{ readonly id: string }>;
      readonly owner?: string;
    };
    assert.deepStrictEqual(
      args.waitFor?.map((held) => held.id),
      [staged.id],
    );
    assert.strictEqual(
      args.owner,
      threadKey({ environmentId: memoryEnvironmentId, threadId: props.threadId }),
    );
  });

  it("a held send keeps a sent video's thumbnail while it uploads, as apps/web (#57782)", () => {
    const s = started();
    s.send(ComposerMessage.UpdatedDraft({ value: "Watch this" }));
    s.send(
      ComposerMessage.ChoseFiles({
        files: [new File(["clip"], "clip.mp4", { type: "video/mp4" })],
      }),
    );
    const id = s.current.model.pending[0]!.id;
    settle(s);
    s.send(ComposerMessage.ReceivedLocalPreview({ id, url: "blob:clip", open: false }));
    settle(s);
    s.send(ComposerMessage.PressedSend({ alternate: false })).emitted(ComposerEvents.SentPrompt());
    const [send] = pendingNamed(s, "t3/ComposerSendPrompt");
    assert(send !== undefined);
    const args = send.command.args as { readonly heldPreviews?: ReadonlyArray<unknown> };
    assert.deepStrictEqual(args.heldPreviews, [{ src: "blob:clip", video: true }]);
  });

  it("a held send that failed comes back into its draft, its files as tiles", () => {
    const s = started();
    s.given({ ...s.current.model, draft: "Typed since" });
    settle(s);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.shared(HeldSendFailures, [
      {
        id: "held-1",
        message: "Failed to send message.",
        text: "Ship it [notes.txt](t3-context://v1/file/file_pending-1)",
        attachments: [],
        previews: {},
        waiting: [{ id: "pending-1", type: "file", replaces: ["file_pending-1"] }],
      },
    ]);
    // Its onChange takes the failure back as soon as it is shared.
    assert.strictEqual(
      s.current.model.draft,
      "Typed since\n\nShip it [notes.txt](t3-context://v1/file/file_pending-1)",
    );
    assert.strictEqual(s.current.model.uploadError, "Failed to send message.");
    assert.lengthOf(pendingNamed(s, "t3/ComposerRestoreHeldUploads"), 1);
    assert.lengthOf(pendingNamed(s, "HeldSendFailures.set"), 1);
  });

  it("removing a file while it uploads lets a draft's held send go without it", () => {
    // A new thread's draft holds its send in the composer, as before its thread exists.
    const s = started({ sendsDirectly: false });
    s.send(ComposerMessage.UpdatedDraft({ value: "Ship it" }));
    s.send(ComposerMessage.ChoseFiles({ files: [new File(["hi"], "notes.txt")] }));
    const id = s.current.model.pending[0]!.id;
    settle(s);
    s.send(ComposerMessage.PressedSend({ alternate: false }));
    assert.isTrue(s.current.model.sendAfterUpload);
    s.send(ComposerMessage.RemovedPendingAttachment({ id })).emitted(
      ComposerEvents.SubmittedPrompt({ text: "Ship it" }),
    );
    assert.strictEqual(s.current.model.uploading, 0);
    settle(s);
    // Its upload landing later is dropped rather than put back in the draft.
    s.send(
      ComposerMessage.SucceededUploadFile({
        attachment: { ...landed, type: "file", name: "notes.txt" },
        previewUrl: null,
        pendingId: id,
      }),
    );
    assert.lengthOf(s.current.model.attachments, 0);
  });

  it("an image tile shows its picture while it uploads and opens it at full size after", () => {
    const s = started();
    const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
    s.send(ComposerMessage.ChoseFiles({ files: [file] }));
    const id = s.current.model.pending[0]!.id;
    assert.lengthOf(pendingNamed(s, "t3/ComposerMakeLocalPreview"), 1);
    settle(s);
    s.send(ComposerMessage.ReceivedLocalPreview({ id, url: "blob:local", open: false }));
    assert.strictEqual(s.current.model.pending[0]?.previewUrl, "blob:local");
    s.send(
      ComposerMessage.SucceededUploadFile({
        attachment: landed,
        previewUrl: "data:image/webp;base64,AA==",
        fullUrl: "blob:full",
        pendingId: id,
      }),
    );
    settle(s);
    s.send(ComposerMessage.PressedAttachmentImage({ id: landed.id }));
    const [shown] = pendingNamed(s, "t3/ComposerShowLightbox");
    const gallery = shown?.command.args as { readonly items: ReadonlyArray<{ src: string }> };
    assert.strictEqual(gallery.items[0]?.src, "blob:full");
  });
});

it("an empty draft on a stopped thread resumes it instead of sending", () => {
  const s = Story.start(ComposerNoDeps, { ...props, canResume: true }).shared(
    DraftReviewComments,
    [],
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  s.send(ComposerMessage.PressedSend({ alternate: false }));
  s.emitted(ComposerEvents.RequestedResume());
});

it("a fallback model notice's Use action switches back to the default model", () => {
  const s = Story.start(ComposerNoDeps, {
    ...props,
    modelFallback: {
      key: "claude:2026-12-04T00:00:00Z",
      fallbackModelName: "GPT-5",
      defaultProviderName: "Claude",
      defaultModelName: "Opus",
      resetsAt: null,
      defaultProvider: ProviderInstanceId.make("claude"),
      defaultModel: "opus",
    },
  })
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  s.send(ComposerMessage.PressedUseDefaultModel());
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.emitted(
    ComposerEvents.SelectedModel({ provider: ProviderInstanceId.make("claude"), model: "opus" }),
  );
});

it("reopening voice setup shows the model download still running, as apps/web (#51764)", () => {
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
    ComposerMessage.NeededVoiceModel({
      modelId: "english",
      benchmarkTier: "cpu",
      clientHost: false,
    }),
  );
  s.send(
    ComposerMessage.LoadedVoiceSetup({
      model: {
        id: "english",
        name: "English",
        size: 100,
        downloaded: null,
        verifying: false,
        recommended: true,
      },
      language: "en",
      catalogFailed: false,
    }),
  );
  s.send(ComposerMessage.PressedDownloadVoiceModel());
  settle();
  s.send(ComposerMessage.DismissedVoiceSetup());
  assert.deepInclude(s.current.model.voiceSetup, { open: false, downloading: true });
  const before = s.current.pending.length;
  s.send(ComposerMessage.PressedVoice());
  assert.deepInclude(s.current.model.voiceSetup, { open: true, downloading: true });
  assert.strictEqual(s.current.model.voice, "idle");
  assert.strictEqual(s.current.pending.length, before);
});

it("on this computer a missing model downloads beside the mic, without the dialog, as apps/web", () => {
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
    ComposerMessage.NeededVoiceModel({
      modelId: "english",
      benchmarkTier: "cpu",
      clientHost: true,
    }),
  );
  assert.deepInclude(s.current.model.voiceSetup, { open: false, inline: true });
  settle();
  s.send(
    ComposerMessage.LoadedVoiceSetup({
      model: {
        id: "english",
        name: "English",
        size: 100,
        downloaded: null,
        verifying: false,
        recommended: true,
      },
      language: "en",
      catalogFailed: false,
    }),
  );
  assert.deepInclude(s.current.model.voiceSetup, { open: false, downloading: true });
  settle();
  // A press while it downloads leaves the progress beside the mic.
  s.send(ComposerMessage.PressedVoice());
  assert.deepInclude(s.current.model.voiceSetup, { open: false, downloading: true });
  s.send(ComposerMessage.CompletedVoiceModelDownload({ ready: false, error: "Disk full" }));
  // A failure opens the dialog, which explains it and offers the retry.
  assert.deepInclude(s.current.model.voiceSetup, {
    open: true,
    inline: false,
    downloading: false,
    error: "Disk full",
  });
});

it("a dictation that heard nothing shows a quiet note that clears itself, as apps/web", () => {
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
  s.send(ComposerMessage.PressedVoice());
  settle();
  s.send(ComposerMessage.StartedVoice()).send(ComposerMessage.PressedVoice());
  settle();
  s.send(ComposerMessage.SucceededStopVoice({ text: "  ", cleanUp: false }));
  settle();
  assert.strictEqual(s.current.model.voiceError?.code, "no-speech");
  s.send(ComposerMessage.ElapsedQuietNoSpeech());
  assert.strictEqual(s.current.model.voice, "idle");
  assert.strictEqual(s.current.model.voiceError, null);
});

it("dictating over part of the draft replaces the selection, as apps/web", () => {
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
  s.send(ComposerMessage.EditedPrompt({ value: "Fix the bug now", cursor: 15, textChanged: true }));
  s.send(
    ComposerMessage.EditedPrompt({
      value: "Fix the bug now",
      cursor: 4,
      selectionEnd: 11,
      textChanged: false,
    }),
  );
  settle();
  s.send(ComposerMessage.PressedVoice());
  settle();
  s.send(ComposerMessage.StartedVoice()).send(ComposerMessage.PressedVoice());
  settle();
  s.send(ComposerMessage.SucceededStopVoice({ text: "this crash", cleanUp: false }));
  settle();
  assert.strictEqual(s.current.model.draft, "Fix this crash now");
  assert.strictEqual(s.current.model.cursor, "Fix this crash".length);
});

it("a dictation that heard nothing offers Record again, and a failure after Cancel shows nothing", () => {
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
  s.send(ComposerMessage.StartedVoice()).send(ComposerMessage.PressedVoice());
  settle();
  s.send(ComposerMessage.SucceededStopVoice({ text: "  ", cleanUp: false }));
  settle();
  assert.strictEqual(s.current.model.voice, "failed");
  assert.deepStrictEqual(s.current.model.voiceError, {
    message: "No speech was detected.",
    code: "no-speech",
    recording: null,
  });
  // Nothing was kept, so the pill's button records again.
  s.send(ComposerMessage.PressedRetryVoice());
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

it("dictating in a quote's comment editor fills the comment, not the prompt", () => {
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
  s.send(
    ComposerMessage.ReceivedCitation({
      citation: {
        version: 1,
        environmentId: memoryEnvironmentId,
        threadId: ThreadId.make("thread-1"),
        messageId: MessageId.make("msg-answer"),
        text: "clamp",
        start: 6,
        end: 11,
        prefix: "Added ",
        suffix: ".",
      },
    }),
  );
  settle();
  const prompt = s.current.model.draft;
  s.send(ComposerMessage.PressedCommentVoice());
  settle();
  // apps/web's TextFieldDictationCover: the empty comment, not the prompt, decides the level's place.
  assert.isFalse(s.current.model.voiceDraftHadText);
  s.send(ComposerMessage.StartedVoice()).send(ComposerMessage.PressedCommentVoice());
  settle();
  s.send(ComposerMessage.SucceededStopVoice({ text: "Why here?", cleanUp: false }));
  settle();
  assert.strictEqual(s.current.model.citationComment?.draft, "Why here?");
  assert.strictEqual(s.current.model.draft, prompt);
});

it("a fresh quote's comment opens at the quoted text, and at its chip once that text unloads", () => {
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
    ComposerMessage.ReceivedCitation({
      citation: {
        version: 1,
        environmentId: memoryEnvironmentId,
        threadId: ThreadId.make("thread-1"),
        messageId: MessageId.make("msg-answer"),
        text: "clamp",
        start: 6,
        end: 11,
        prefix: "Added ",
        suffix: ".",
      },
    }),
  );
  settle();
  assert.strictEqual(s.current.model.citationComment?.atSource, true);
  s.send(ComposerMessage.ChangedCitationComment({ draft: "Why" }));
  settle();
  // The timeline virtualizes rows: the editor stays open, with what was typed, over the chip.
  s.send(ComposerMessage.LostCitationSource());
  assert.deepInclude(s.current.model.citationComment, { atSource: false, draft: "Why" });
});

it("Right arrow in the model search picks the highlighted model and stays in the picker", () => {
  const s = Story.start(ComposerNoDeps, props)
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("settings").keepPending("catalog").keepPending("notices");
  s.send(ComposerMessage.RequestedOpenPanel({ panel: "model" }));
  for (const pending of s.current.pending) s.keepPending(pending.command);
  const claude = ProviderInstanceId.make("claude");
  s.send(ComposerMessage.PressedModelSearchEffortKey({ provider: claude, model: "opus" })).emitted(
    ComposerEvents.SelectedModel({ provider: claude, model: "opus" }),
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);
  assert.strictEqual(s.current.model.panel, "model");
});

const feedbackKey = threadKey({ environmentId: memoryEnvironmentId, threadId: props.threadId });

describe("Composer Codex /feedback", () => {
  const started = (feedback: ReadonlyArray<CodexFeedbackSubmission> = []) => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, feedback);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("notices");
    return s.loaded("catalog", MEMORY_COMPOSER_CATALOG);
  };

  it("checks for a Codex session, then uploads and clears the draft instead of sending", () => {
    const s = started();
    s.send(ComposerMessage.UpdatedDraft({ value: "/feedback flaky tests" }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("serverConfig");
    s.send(ComposerMessage.PressedSend({ alternate: false }));
    const check = s.current.pending.find(
      (pending) => pending.command.name === "t3/ComposerCheckCodexFeedback",
    );
    assert.deepStrictEqual(check?.command.args, {
      threadId: "thread-1",
      command: "/feedback flaky tests",
      reason: "flaky tests",
    });
    s.keepPending(check!.command);
    s.send(
      ComposerMessage.CheckedCodexFeedback({
        started: true,
        command: "/feedback flaky tests",
        reason: "flaky tests",
      }),
    );
    assert.strictEqual(s.current.model.draft, "");
    const upload = s.current.pending.find(
      (pending) => pending.command.name === "t3/ComposerUploadCodexFeedback",
    );
    assert.deepStrictEqual(upload?.command.args, {
      key: feedbackKey,
      threadId: "thread-1",
      command: "/feedback flaky tests",
      reason: "flaky tests",
    });
  });

  it("asks for a Codex session first and keeps the draft", () => {
    const s = started();
    s.send(ComposerMessage.UpdatedDraft({ value: "/feedback" }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("serverConfig");
    s.send(ComposerMessage.CheckedCodexFeedback({ started: false, command: "/feedback" })).sent(
      Toast.Owner,
      Toast.add({
        id: "composer-codex-feedback",
        variant: "warning",
        title: "Start a Codex thread first",
        description: "Send a message before you submit feedback.",
      }),
    );
    assert.strictEqual(s.current.model.draft, "/feedback");
  });

  it("holds every send while an upload is on its way", () => {
    const s = started([
      {
        id: MessageId.make("fb-1"),
        command: "/feedback",
        createdAt: "2026-12-03T00:00:00.000Z",
        status: "uploading",
      },
    ]);
    s.send(ComposerMessage.UpdatedDraft({ value: "Ship it" }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(ComposerMessage.PressedSend({ alternate: false }));
    assert.strictEqual(s.current.model.draft, "Ship it");
  });

  it("dismissing a notice drops it from the thread's submissions", () => {
    const sent = {
      id: MessageId.make("fb-1"),
      command: "/feedback",
      createdAt: "2026-12-03T00:00:00.000Z",
      status: "sent" as const,
      feedbackId: "019a-feedback",
    };
    const s = started([sent]);
    s.send(ComposerMessage.DismissedFeedback({ id: sent.id }));
    const set = s.current.pending.find(
      (pending) => pending.command.name === "CodexFeedbackSubmissions.set",
    );
    assert.deepStrictEqual(set?.command.args, { arg: feedbackKey, value: [] });
  });
});

describe("pasting copied context", () => {
  const elsewhere = EnvironmentId.make("laptop");
  const image: ImageContextRecord = {
    version: 1,
    kind: "image",
    contextId: ComposerContextId.make("image_att-1"),
    label: "shot.png",
    attachmentId: "att-1",
    name: "shot.png",
    mimeType: "image/png",
    sizeBytes: 4,
  };
  const terminal: TerminalContextRecord = {
    version: 1,
    kind: "terminal",
    contextId: ComposerContextId.make("terminal_t-1"),
    label: "Terminal 1 line 3",
    terminalId: "term-1",
    terminalLabel: "Terminal 1",
    lineStart: 3,
    lineEnd: 3,
    text: "npm ERR!",
  };
  const text = `See ${formatComposerContextReference(image)} and ${formatComposerContextReference(terminal)}`;
  const context = {
    version: 1 as const,
    source: { environmentId: elsewhere },
    records: [image, terminal],
  };
  const chip = toKindScopedComposerContextId("image", "fresh-1");
  const heldImage = {
    type: "image" as const,
    id: ChatAttachmentId.make("att-held"),
    name: "shot.png",
    mimeType: "image/png",
    sizeBytes: 4,
  };
  const pasted = (options: { readonly holdsImage?: boolean } = {}) => {
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {})
      .given((model) =>
        options.holdsImage
          ? { ...model, attachments: [heldImage], imageKeys: { [heldImage.id]: "same-image" } }
          : model,
      );
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.send(ComposerMessage.UpdatedDraft({ value: "Hi " }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(ComposerMessage.PastedContext({ text, context, selection: { start: 3, end: 3 } }));
    const prepare = s.current.pending.find(
      (pending) => pending.command.name === "t3/ComposerPreparePastedContext",
    );
    assert.deepInclude(prepare?.command.args, { draft: "Hi ", readLinks: false });
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(
      ComposerMessage.PreparedPastedContext({
        text,
        context,
        selection: { start: 3, end: 3 },
        draft: "Hi ",
        ids: ["fresh-1", "fresh-2"],
        linked: [],
      }),
    );
    return s;
  };

  it("brings the records back with their chips and reads the image from its machine", () => {
    const s = pasted();
    assert.isTrue(s.current.model.draft.startsWith("Hi See "));
    assert.deepStrictEqual(
      collectComposerContextReferences(s.current.model.draft).map((ref) => ref.contextId),
      [chip, terminal.contextId],
    );
    assert.deepStrictEqual(s.current.model.annotations, [terminal]);
    const read = s.current.pending.find(
      (pending) => pending.command.name === "t3/ComposerImportPastedAttachment",
    );
    assert.deepStrictEqual(read?.command.args, {
      sourceEnvironmentId: elsewhere,
      record: image,
      contextId: chip,
      annotation: null,
    });
    // The send waits for the image, as apps/web's pending draft work holds it.
    assert.strictEqual(s.current.model.uploading, 1);
    for (const pending of s.current.pending) s.keepPending(pending.command);

    s.send(
      ComposerMessage.ReceivedPastedAttachment({
        contextId: chip,
        annotation: null,
        file: new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" }),
      }),
    );
    for (const pending of s.current.pending) s.keepPending(pending.command);
    assert.deepInclude(s.current.model.pending[0], { status: "uploading", replaces: [chip] });
    assert.deepInclude(
      promptEditorRecords(s.current.model, undefined).find((record) => record.contextId === chip),
      { upload: "uploading" },
    );
  });

  it("a file matching a held file restored without its bytes uploads, as a pasted chip's copy does, as apps/web (#61041)", () => {
    const heldFile = {
      type: "file" as const,
      id: ChatAttachmentId.make("att-notes"),
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
    };
    // A chip pasted from a message whose notes.txt was edited to the same size.
    const draftChip = "file_pasted";
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {})
      .given((model) => ({
        ...model,
        attachments: [heldFile],
        draft: `See ${formatComposerContextReference({
          kind: "file",
          contextId: ComposerContextId.make(draftChip),
          label: "notes.txt",
        })}`,
      }))
      .loaded("catalog", MEMORY_COMPOSER_CATALOG);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("notices");
    const edit = () => new File(["hello"], "notes.txt", { type: "text/plain" });
    s.send(
      ComposerMessage.ChoseFiles({
        files: [edit(), edit(), new File(["other"], "other.txt", { type: "text/plain" })],
      }),
    );
    for (const pending of s.current.pending) s.keepPending(pending.command);
    // The held file's bytes are unknown, so nothing can show the picks repeat it.
    assert.deepStrictEqual(
      s.current.model.pending.map((entry) => entry.file.name),
      ["notes.txt", "notes.txt", "other.txt"],
    );

    s.send(
      ComposerMessage.ReceivedPastedAttachment({
        contextId: draftChip,
        annotation: null,
        file: edit(),
      }),
    );
    for (const pending of s.current.pending) s.keepPending(pending.command);
    assert.deepInclude(s.current.model.pending.at(-1), {
      status: "uploading",
      replaces: [draftChip],
    });
  });

  it("a chosen file with a held file's name, type and size is kept when its bytes differ, as apps/web (#58010)", () => {
    const heldFile = {
      type: "file" as const,
      id: ChatAttachmentId.make("att-notes"),
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
    };
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {})
      .given((model) => ({
        ...model,
        attachments: [heldFile],
        imageKeys: { "att-notes": "notes-bytes" },
      }))
      .loaded("catalog", MEMORY_COMPOSER_CATALOG);
    const settle = () => {
      for (const pending of s.current.pending) s.keepPending(pending.command);
    };
    settle();
    s.keepPending("settings").keepPending("notices");
    const notes = (text: string) => new File([text], "notes.txt", { type: "text/plain" });
    s.send(ComposerMessage.ChoseFiles({ files: [notes("hello"), notes("world")] }));
    settle();
    const [same, edit] = s.current.model.pending;
    assert.isDefined(same);
    assert.isDefined(edit);
    for (const [entry, id, dedupKey] of [
      [same, "att-same", "notes-bytes"],
      [edit, "att-edit", "edited-bytes"],
    ] as const) {
      s.send(
        ComposerMessage.SucceededUploadFile({
          attachment: { ...heldFile, id: ChatAttachmentId.make(id) },
          previewUrl: null,
          pendingId: entry.id,
          dedupKey,
        }),
      );
      settle();
    }
    assert.deepStrictEqual(
      s.current.model.attachments.map((attachment) => attachment.id),
      ["att-notes", "att-edit"],
    );
  });

  it("a re-pasted file with the held file's bytes points its chip at the held one, as apps/web (#52922)", () => {
    const heldFile = {
      type: "file" as const,
      id: ChatAttachmentId.make("att-notes"),
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
    };
    const chip = (id: string) =>
      formatComposerContextReference({
        kind: "file",
        contextId: ComposerContextId.make(id),
        label: "notes.txt",
      });
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {})
      .given((model) => ({
        ...model,
        attachments: [heldFile],
        imageKeys: { "att-notes": "notes-bytes" },
        draft: `See ${chip("file_same")} and ${chip("file_edit")}`,
      }))
      .loaded("catalog", MEMORY_COMPOSER_CATALOG);
    const settle = () => {
      for (const pending of s.current.pending) s.keepPending(pending.command);
    };
    settle();
    s.keepPending("settings").keepPending("notices");
    for (const contextId of ["file_same", "file_edit"]) {
      s.send(
        ComposerMessage.ReceivedPastedAttachment({
          contextId,
          annotation: null,
          file: new File(["hello"], "notes.txt", { type: "text/plain" }),
        }),
      );
      settle();
    }
    const [same, edit] = s.current.model.pending;
    assert.isDefined(same);
    assert.isDefined(edit);
    s.send(
      ComposerMessage.SucceededUploadFile({
        attachment: { ...heldFile, id: ChatAttachmentId.make("att-same") },
        previewUrl: null,
        pendingId: same.id,
        dedupKey: "notes-bytes",
      }),
    );
    settle();
    s.send(
      ComposerMessage.SucceededUploadFile({
        attachment: { ...heldFile, id: ChatAttachmentId.make("att-edit") },
        previewUrl: null,
        pendingId: edit.id,
        dedupKey: "edited-bytes",
      }),
    );
    settle();
    assert.deepStrictEqual(
      s.current.model.attachments.map((attachment) => attachment.id),
      ["att-notes", "att-edit"],
    );
    assert.deepStrictEqual(
      collectComposerContextReferences(s.current.model.draft).map((ref) => ref.contextId),
      [
        toKindScopedComposerContextId("file", "att-notes"),
        toKindScopedComposerContextId("file", "att-edit"),
      ],
    );
  });

  it("a re-pasted image's chip points at the copy the draft holds, as apps/web (#52456)", () => {
    const s = pasted({ holdsImage: true });
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(
      ComposerMessage.ReceivedPastedAttachment({
        contextId: chip,
        annotation: null,
        file: new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" }),
      }),
    );
    for (const pending of s.current.pending) s.keepPending(pending.command);
    const [staged] = s.current.model.pending;
    assert.isDefined(staged);
    s.send(
      ComposerMessage.SucceededUploadFile({
        attachment: { ...heldImage, id: ChatAttachmentId.make("att-copy") },
        previewUrl: null,
        pendingId: staged.id,
        dedupKey: "same-image",
      }),
    );
    for (const pending of s.current.pending) s.keepPending(pending.command);
    assert.deepStrictEqual(s.current.model.attachments, [heldImage]);
    assert.include(
      collectComposerContextReferences(s.current.model.draft).map((ref) => ref.contextId),
      toKindScopedComposerContextId("image", "att-held"),
    );
    assert.notInclude(
      collectComposerContextReferences(s.current.model.draft).map((ref) => ref.contextId),
      chip,
    );
  });

  it("a picture that cannot be read says why and stops holding the send", () => {
    const s = pasted();
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(
      ComposerMessage.FailedPastedAttachment({
        contextId: "image_shot",
        name: "shot.png",
        reason: "disconnected",
      }),
    ).sent(
      Toast.Owner,
      Toast.add({
        id: "composer-paste-import:shot.png",
        variant: "error",
        title: "Couldn't bring shot.png into this message",
        description:
          "The environment it came from is not connected. Remove the chip or attach the file again.",
      }),
    );
    assert.strictEqual(s.current.model.uploading, 0);
    assert.deepStrictEqual(s.current.model.pending, []);
  });
});

describe("pasting copied context into a question's answer", () => {
  const elsewhere = EnvironmentId.make("laptop");
  const shot = (id: string): ImageContextRecord => ({
    version: 1,
    kind: "image",
    contextId: ComposerContextId.make(`image_${id}`),
    label: `${id}.png`,
    attachmentId: id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 4,
  });
  const settle = (s: ReturnType<typeof startAsked>) => {
    for (const pending of s.current.pending) s.keepPending(pending.command);
  };
  const paste = (s: ReturnType<typeof startAsked>, record: ImageContextRecord, id: string) => {
    const answer = s.current.model.questionDraft?.answers["db"]?.customAnswer ?? "";
    const text = `Like ${formatComposerContextReference(record)}`;
    s.send(
      ComposerMessage.PreparedPastedContext({
        text,
        context: { version: 1, source: { environmentId: elsewhere }, records: [record] },
        selection: { start: answer.length, end: answer.length },
        draft: answer,
        ids: [id],
        linked: [],
      }),
    );
    settle(s);
    return toKindScopedComposerContextId("image", id);
  };
  const received = (s: ReturnType<typeof startAsked>, contextId: string) => {
    s.send(
      ComposerMessage.ReceivedPastedAttachment({
        contextId,
        annotation: null,
        file: new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" }),
      }),
    );
    settle(s);
  };
  const asked = () => startAsked().loaded("catalog", MEMORY_COMPOSER_CATALOG);
  const pick = (s: ReturnType<typeof startAsked>) => {
    s.send(ComposerMessage.PickedQuestionOption({ value: "Postgres" })).sent(
      Toast.ScopedOwner,
      Toast.addScoped(threadScope, {
        id: "composer-question-set-aside",
        variant: "info",
        title: "Your typed text was set aside",
        description: "It will be back in the composer once the question is answered.",
      }),
    );
    settle(s);
  };

  it("puts the text in the answer and the downloaded image in the answer's files", () => {
    const s = asked();
    const chip = paste(s, shot("one"), "fresh-1");
    assert.strictEqual(s.current.model.draft, "");
    assert.strictEqual(s.current.model.questionDraft?.answers["db"]?.customAnswer, "Like ");
    assert.strictEqual(s.current.model.uploading, 0);
    received(s, chip);
    assert.deepStrictEqual(s.current.model.pending, []);
    assert.deepInclude(s.current.model.questionAttachments[0], {
      questionId: "db",
      status: "uploading",
    });
    assert.deepStrictEqual(s.current.model.questionImports, []);
  });

  it("an option picked while the screenshot downloads keeps it off the question (#49639)", () => {
    const s = asked();
    const chip = paste(s, shot("one"), "fresh-1");
    pick(s);
    received(s, chip);
    assert.deepStrictEqual(s.current.model.questionAttachments, []);
    assert.deepStrictEqual(s.current.model.pending, []);
  });

  it("a screenshot set aside by an option stays out of a replacement answer (#49906)", () => {
    const s = asked();
    const stale = paste(s, shot("one"), "fresh-1");
    pick(s);
    s.send(ComposerMessage.EditedPrompt({ value: "Other", cursor: 5, textChanged: true }));
    settle(s);
    const current = paste(s, shot("two"), "fresh-2");
    received(s, stale);
    assert.deepStrictEqual(s.current.model.questionAttachments, []);
    received(s, current);
    assert.lengthOf(s.current.model.questionAttachments, 1);
  });

  it("a question image set aside while preparing cancels the held send (#51677)", () => {
    const s = Story.start(ComposerNoDeps, { ...props, pendingQuestion, sendsDirectly: false })
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.given({ ...s.current.model, draft: "Look at this", uploading: 1 });
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.send(ComposerMessage.PressedSend({ alternate: false }));
    settle(s);
    assert.isTrue(s.current.model.sendAfterUpload);
    s.send(ComposerMessage.ArrivedQuestion({ requestId })).loaded(
      "catalog",
      MEMORY_COMPOSER_CATALOG,
    );
    s.send(ComposerMessage.EditedPrompt({ value: "Like this", cursor: 9, textChanged: true }));
    s.send(
      ComposerMessage.ChoseFiles({
        files: [new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" })],
      }),
    );
    settle(s);
    assert.isTrue(s.current.model.sendAfterUpload);
    pick(s);
    assert.isFalse(s.current.model.sendAfterUpload);
  });

  it("restoring a custom answer brings back an image set aside while preparing (#49643)", () => {
    const s = asked();
    s.send(ComposerMessage.EditedPrompt({ value: "Like this", cursor: 9, textChanged: true }));
    s.send(
      ComposerMessage.ChoseFiles({
        files: [new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" })],
      }),
    );
    const [staged] = s.current.model.questionAttachments;
    assert.isDefined(staged);
    settle(s);
    pick(s);
    assert.deepInclude(s.current.model.pending[0], { id: staged.id, status: "uploading" });
    // The editor's undo brings the answer back while the image is still being prepared.
    s.send(ComposerMessage.EditedPrompt({ value: "Like this", cursor: 9, textChanged: true }));
    settle(s);
    assert.deepStrictEqual(s.current.model.pending, []);
    assert.deepInclude(s.current.model.questionAttachments[0], {
      id: staged.id,
      status: "uploading",
    });
    const attachment = {
      type: "image" as const,
      id: ChatAttachmentId.make("att-shot"),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    s.send(
      ComposerMessage.SucceededUploadFile({ attachment, previewUrl: null, pendingId: staged.id }),
    );
    settle(s);
    assert.deepStrictEqual(s.current.model.attachments, []);
    assert.deepInclude(s.current.model.questionAttachments[0], {
      status: "ready",
      uploaded: attachment,
    });
  });
});

// apps/web's sendStandaloneCommand, as the goal line's Resume and Clear use it.
describe("Composer standalone command", () => {
  const started = (overrides: Partial<ComposerProps> = {}) => {
    const s = Story.start(ComposerNoDeps, { ...props, ...overrides })
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, []);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("notices");
    return s.loaded("catalog", MEMORY_COMPOSER_CATALOG);
  };

  it("goes on the picked model, options and permission mode, saving the branch, and leaves the draft", () => {
    const s = started({
      checkoutBranch: "main",
      runtimeMode: "full-access",
      interactionMode: "plan",
    }).keepPending("runtimeModeLimits");
    s.send(ComposerMessage.UpdatedDraft({ value: "half a thought" }));
    s.send(ComposerMessage.SelectedModelOption({ id: "reasoningEffort", value: "high" }));
    // The trait is remembered for the model, as apps/web's sticky options.
    for (const pending of s.current.pending) s.keepPending(pending.command);
    // apps/web keeps the pick in the draft; the send saves it.
    s.send(ComposerMessage.PickedRuntimeMode({ runtimeMode: "auto" })).emitted(
      ComposerEvents.SelectedRuntimeMode({ runtimeMode: "auto" }),
    );
    assert.isUndefined(
      s.current.pending.find((pending) => pending.command.name === "t3/ComposerSetRuntimeMode"),
    );
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(
      ComposerMessage.ReceivedSendCommandRequest({
        seq: 4,
        text: "/goal resume",
        failureMessage: "Failed to resume goal.",
      }),
    ).emitted(ComposerEvents.HandledRequest({ seq: 4 }));
    const send = s.current.pending.find(
      (pending) => pending.command.name === "t3/ComposerSendPrompt",
    );
    assert.deepStrictEqual(send?.command.args, {
      input: {
        threadId: props.threadId,
        text: "/goal resume",
        provider: props.provider,
        model: props.model,
        modelOptions: [{ id: "reasoningEffort", value: "high" }],
        attachments: [],
        dispatchMode: "auto",
        freshContext: false,
        threadMentions: [],
        compactFirst: false,
        nextTurn: { branch: "main", runtimeMode: "auto", interactionMode: "default" },
      },
      queuedKey: feedbackKey,
      standalone: { failureMessage: "Failed to resume goal.", locale: "en" },
    });
    assert.strictEqual(s.current.model.draft, "half a thought");
    s.keepPending(send!.command);
    s.send(ComposerMessage.FailedSendCommand({ message: "Failed to resume goal." }));
    s.emitted(ComposerEvents.FailedSendCommand({ message: "Failed to resume goal." }));
    assert.strictEqual(s.current.model.draft, "half a thought");
  });

  it("an ordinary send saves the checkout's branch first, and nothing that already matches", () => {
    const sendOf = (s: ReturnType<typeof started>) => {
      s.send(ComposerMessage.UpdatedDraft({ value: "Carry on" }));
      for (const pending of s.current.pending) s.keepPending(pending.command);
      s.send(ComposerMessage.PressedSend({ alternate: false }));
      const args = s.current.pending.find(
        (pending) => pending.command.name === "t3/ComposerSendPrompt",
      )?.command.args;
      return args !== null && typeof args === "object" && "input" in args ? args.input : undefined;
    };
    assert.deepInclude(sendOf(started({ checkoutBranch: "main", runtimeMode: "auto" })), {
      nextTurn: { branch: "main" },
    });
    assert.notProperty(sendOf(started({ runtimeMode: "auto" })), "nextTurn");
  });

  it("every send starts the thread back in the default mode, each time it is in plan mode", () => {
    const s = started({ interactionMode: "plan" });
    const send = (text: string) => {
      s.send(ComposerMessage.UpdatedDraft({ value: text }));
      for (const pending of s.current.pending) s.keepPending(pending.command);
      s.send(ComposerMessage.PressedSend({ alternate: false }));
      const args = s.current.pending
        .filter((pending) => pending.command.name === "t3/ComposerSendPrompt")
        .at(-1)?.command.args;
      for (const pending of s.current.pending) s.keepPending(pending.command);
      s.emitted(ComposerEvents.SentPrompt());
      return args !== null && typeof args === "object" && "input" in args ? args.input : undefined;
    };
    // apps/web's persistThreadSettingsForNextTurn sends the default mode, then the thread keeps it.
    assert.deepInclude(send("plan it"), { nextTurn: { interactionMode: "default" } });
    s.props((current) => ({ ...current, interactionMode: "default" }));
    assert.notProperty(send("carry on"), "nextTurn");
    // An agent put the thread back in plan mode: the next send resets it again.
    s.props((current) => ({ ...current, interactionMode: "plan" }));
    assert.deepInclude(send("and again"), { nextTurn: { interactionMode: "default" } });
  });

  it("says the previous message is still sending when a draft is sent meanwhile, as apps/web (#56952)", () => {
    const s = started({ isSending: true });
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(ComposerMessage.PressedSend({ alternate: false }));
    s.send(ComposerMessage.UpdatedDraft({ value: "Carry on" }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.send(ComposerMessage.PressedSend({ alternate: false })).sent(
      Toast.Owner,
      Toast.add({
        id: "composer-still-sending",
        variant: "info",
        title: "Still sending your previous message.",
        description: "Send again once it goes through or fails.",
      }),
    );
    assert.strictEqual(s.current.model.draft, "Carry on");
    assert.isUndefined(
      s.current.pending.find((pending) => pending.command.name === "t3/ComposerSendPrompt"),
    );
  });

  it("sends nothing while another send is on its way or the provider is gone", () => {
    for (const s of [
      started({ isSending: true }),
      started({ provider: ProviderInstanceId.make("gone") }),
    ]) {
      s.send(
        ComposerMessage.ReceivedSendCommandRequest({
          seq: 1,
          text: "/goal clear",
          failureMessage: "Failed to clear goal.",
        }),
      ).emitted(ComposerEvents.HandledRequest({ seq: 1 }));
      assert.isUndefined(
        s.current.pending.find((pending) => pending.command.name === "t3/ComposerSendPrompt"),
      );
    }
  });
});

// A chip's text changes when its upload lands (the pending id becomes the attachment's, here a
// longer one as a server's), and the caret must move with it: Add to chat stages the next file
// without focusing the editor, so nothing else reports a caret and it would land inside the chip.
it("a file added after another landed goes after its chip, not inside it", () => {
  const s = Story.start(ComposerNoDeps, props)
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("settings").keepPending("notices").loaded("catalog", MEMORY_COMPOSER_CATALOG);
  s.send(ComposerMessage.ReceivedInsert({ seq: 1, text: "see " })).emitted(
    ComposerEvents.HandledRequest({ seq: 1 }),
  );
  s.send(ComposerMessage.ReceivedPreviewFile({ file: new File(["one"], "notes.txt") }));
  for (const pending of s.current.pending) s.keepPending(pending.command);
  const [staged] = s.current.model.pending;
  assert.isDefined(staged);
  s.send(
    ComposerMessage.SucceededUploadFile({
      attachment: {
        type: "file",
        id: ChatAttachmentId.make("thread-1-1f0c2e7a-91ee-411d-bab7-815216e56743-attachment-1"),
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 3,
      },
      previewUrl: null,
      pendingId: staged.id,
    }),
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.send(ComposerMessage.ReceivedPreviewFile({ file: new File(["two"], "more.txt") }));
  for (const pending of s.current.pending) s.keepPending(pending.command);
  const references = collectComposerContextReferences(s.current.model.draft);
  assert.deepStrictEqual(
    references.map((reference) => reference.label),
    ["notes.txt", "more.txt"],
  );
  assert.match(s.current.model.draft, /^see \[notes\.txt\]\([^)]+\) \[more\.txt\]\([^)]+\) $/);
});

it("deleting the last stashed prompt closes the drawer, as apps/web", () => {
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
  const entry = (id: string) => ({
    id,
    createdAt: "2026-12-01T00:00:00.000Z",
    text: id,
    attachments: [],
    previews: {},
    imageBytes: {},
  });
  s.send(
    ComposerMessage.CompletedLoadComposerState({ draft: null, stash: [entry("a"), entry("b")] }),
  );
  settle();
  s.send(ComposerMessage.ToggledStash());
  assert.strictEqual(s.current.model.panel, "stash");
  s.send(ComposerMessage.DeletedStash({ id: "a" }));
  settle();
  assert.strictEqual(s.current.model.panel, "stash");
  s.send(ComposerMessage.StoredStash({ entries: [entry("b")] }));
  s.send(ComposerMessage.DeletedStash({ id: "b" }));
  settle();
  assert.strictEqual(s.current.model.panel, "none");
});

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
