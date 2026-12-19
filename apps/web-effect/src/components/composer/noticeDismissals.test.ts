import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { memoryStorage } from "../../domain/composer/appsWebDrafts.test-fixtures.ts";
import { DraftUploads } from "../../services/AttachmentUploads.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { snapshotFromDetail } from "../../domain/thread/timeline.ts";
import { ComposerMessage, ComposerNoDeps } from "../Composer.ts";
import { ThreadView } from "../ThreadView.ts";
import { isResumeCompactionDismissed } from "./noticeDismissals.ts";
import { CodexFeedbackSubmissions } from "./codexFeedback.ts";
import { HeldSendFailures } from "./heldSends.ts";
import { DraftReviewComments } from "./reviewComments.ts";

const FALLBACK_KEY = `t3code:fallback-notice-dismissed:${memoryEnvironmentId}`;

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

const fallback = (key: string) => ({
  key,
  fallbackModelName: "GPT-5",
  defaultProviderName: "Claude",
  defaultModelName: "Opus",
  resetsAt: null,
  defaultProvider: ProviderInstanceId.make("claude"),
  defaultModel: "opus",
});

it.effect("a fallback notice dismissed on this machine, in either app, stays dismissed", () =>
  Effect.gen(function* () {
    // What apps/web's useLocalStorage writes when its notice is dismissed.
    const { storage } = memoryStorage({ [FALLBACK_KEY]: JSON.stringify("claude:2026-12-04") });
    vi.stubGlobal("window", { localStorage: storage });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));

    const s = Story.start(ComposerNoDeps, {
      ...props,
      modelFallback: fallback("claude:2026-12-05"),
    })
      .shared(DraftReviewComments, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    assert.strictEqual(s.current.model.dismissedFallback, "claude:2026-12-04");

    s.send(ComposerMessage.DismissedModelFallback({ key: "claude:2026-12-05" }));
    assert.deepStrictEqual(
      s.current.pending.find((pending) => pending.command.name === "PersistStoredValue")?.command
        .args,
      { key: FALLBACK_KEY, value: JSON.stringify("claude:2026-12-05") },
    );
    assert.strictEqual(s.current.model.dismissedFallback, "claude:2026-12-05");
  }),
);

it.effect("a thread where Claude's resume compaction was refused saves it for its provider", () =>
  Effect.gen(function* () {
    // What apps/web's useLocalStorage writes for another thread on the same provider.
    const { storage } = memoryStorage({
      [`t3code:resume-compaction-dismissed:${memoryEnvironmentId}:claudeAgent`]: "true",
    });
    vi.stubGlobal("window", { localStorage: storage });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    assert.isTrue(isResumeCompactionDismissed(memoryEnvironmentId, "claudeAgent"));
    assert.isFalse(isResumeCompactionDismissed(memoryEnvironmentId, "codex"));

    const thread = snapshotFromDetail({
      threadId: props.threadId,
      title: "Idle",
      status: "idle",
      provider: ProviderInstanceId.make("claudeAgent"),
      model: "opus",
      interactionMode: "default",
      runtimeMode: "full-access",
      branch: null,
      items: [],
    });
    const s = yield* Story.make(ThreadView, {
      threadId: props.threadId,
      projectTitle: "codething-mvp",
      projectIcon: null,
      environmentId: memoryEnvironmentId,
      cwd: props.cwd,
      modelOptions: [],
      diffPanelOpen: false,
      terminalOpen: false,
      theme: "dark" as const,
    });
    s.keepPending("config")
      .keepPending("serverOrigin")
      .keepPending("settings")
      .loaded("worktreeSetup", null)
      .loaded("childInputs", [])
      .loaded("thread", thread);
    const saves = () =>
      s.current.subscriptions().filter((key) => key.includes("resume-compaction-dismissed"));
    assert.deepStrictEqual(saves(), []);
    s.loaded("thread", { ...thread, meta: { ...thread.meta, resumeCompactionDismissed: true } });
    assert.strictEqual(saves().length, 1);
  }),
);
