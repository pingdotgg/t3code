import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { toKindScopedComposerContextId } from "@t3tools/shared/composerContextReferences";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Story } from "effect/ui/testing";

import {
  APPS_WEB_DRAFTS_KEY,
  appsWebComposerDrafts,
  environmentId,
  imageDataUrl,
  memoryStorage,
} from "../../domain/composer/appsWebDrafts.test-fixtures.ts";
import { DraftUploads } from "../../services/AttachmentUploads.ts";
import { ComposerNoDeps } from "../Composer.ts";
import { listDraftSessions } from "../sidebar/draftSessions.ts";
import { CodexFeedbackSubmissions } from "./codexFeedback.ts";
import { HeldSendFailures } from "./heldSends.ts";
import { DraftReviewComments } from "./reviewComments.ts";
import { DraftPendingKeys } from "./pendingKeys.ts";
import { draftPickOf } from "./draftPicks.ts";
import { runtimeModePickOf } from "./runtimeModePicks.ts";
import { StickyModel } from "./stickyModel.ts";

const props = {
  threadId: ThreadId.make("thread-1"),
  environmentId,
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

const withStorage = (entries: Record<string, string>) =>
  Effect.gen(function* () {
    const { storage, values } = memoryStorage(entries);
    vi.stubGlobal("window", { localStorage: storage });
    vi.stubGlobal("localStorage", storage);
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    return values;
  });

const startComposer = () => {
  const s = Story.start(ComposerNoDeps, props)
    .shared(DraftReviewComments, [])
    .shared(DraftPendingKeys, [])
    .shared(CodexFeedbackSubmissions, [])
    .shared(HeldSendFailures, [])
    .shared(DraftUploads, {});
  for (const pending of s.current.pending) s.keepPending(pending.command);
  return s;
};

it.effect("a composer opened with only apps/web's drafts in storage shows its unsent draft", () =>
  Effect.gen(function* () {
    const raw = JSON.stringify(appsWebComposerDrafts);
    const values = yield* withStorage({ [APPS_WEB_DRAFTS_KEY]: raw });

    const s = startComposer();
    assert.match(s.current.model.draft, /^Look at !\[shot\.png\]/);
    assert.deepStrictEqual(
      s.current.model.attachments.map((attachment) => attachment.id),
      ["att-file-1"],
    );
    assert.deepInclude(s.current.model.reattach[0], {
      id: "img-1",
      replaces: [toKindScopedComposerContextId("image", "img-1")],
      dataUrl: imageDataUrl,
    });
    assert.strictEqual(s.current.model.runtimeModeOverride, "approval-required");
    // The context its chips stand for comes along.
    assert.deepStrictEqual(
      s.current.model.annotations.map((record) => [record.kind, record.label]),
      [
        ["terminal", "Terminal 1 lines 3-4"],
        ["environment", "Laptop"],
      ],
    );
    assert.deepStrictEqual(
      s.current.model.threadMentions.map((mention) => mention.title),
      ["Fix the build"],
    );

    const sessions = yield* listDraftSessions;
    assert.deepStrictEqual(
      sessions.map((session) => [session.draftId, session.composerKey, session.branch]),
      [["draft-1", "draft:draft-1", "feature/x"]],
    );
    assert.deepStrictEqual(Option.getOrNull(StickyModel.read()), {
      provider: "codex",
      model: "gpt-5.5",
    });
    assert.strictEqual(runtimeModePickOf(`${environmentId}\u0000thread-1`), "approval-required");
    assert.deepStrictEqual(draftPickOf(`${environmentId}\u0000thread-1`), {
      model: {
        provider: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "low" }],
      },
      interactionMode: "plan",
    });
    // apps/web's own copy stays, for going back to apps/web.
    assert.strictEqual(values.get(APPS_WEB_DRAFTS_KEY), raw);
  }),
);

it.effect("a draft cleared here does not come back from apps/web's copy", () =>
  Effect.gen(function* () {
    const values = yield* withStorage({
      [APPS_WEB_DRAFTS_KEY]: JSON.stringify(appsWebComposerDrafts),
      "t3code.effect.composer.stickyModel": JSON.stringify({ provider: "codex", model: "mine" }),
    });
    startComposer();
    values.delete(`t3code.effect.draft.${environmentId}\u0000thread-1`);

    assert.strictEqual(startComposer().current.model.draft, "");
    // The app's own pick wins over apps/web's.
    assert.deepStrictEqual(Option.getOrNull(StickyModel.read()), {
      provider: "codex",
      model: "mine",
    });
  }),
);
