import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";

import { memoryStorage } from "../../domain/composer/appsWebDrafts.test-fixtures.ts";
import { DraftUploads } from "../../services/AttachmentUploads.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { ComposerEvents, ComposerMessage, ComposerNoDeps } from "../Composer.ts";
import { CodexFeedbackSubmissions } from "./codexFeedback.ts";
import { HeldSendFailures } from "./heldSends.ts";
import { DraftReviewComments } from "./reviewComments.ts";
import { DraftPendingKeys } from "./pendingKeys.ts";

const KEY = "t3code.effect.composer.stickyOptions";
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

it.effect("a picked model starts with the traits last chosen for it, as apps/web", () =>
  Effect.gen(function* () {
    const { storage } = memoryStorage({
      [KEY]: JSON.stringify({ "codex::gpt-5.5": [{ id: "reasoningEffort", value: "xhigh" }] }),
    });
    vi.stubGlobal("window", { localStorage: storage });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const s = Story.start(ComposerNoDeps, props)
      .shared(DraftReviewComments, [])
      .shared(DraftPendingKeys, [])
      .shared(CodexFeedbackSubmissions, [])
      .shared(HeldSendFailures, [])
      .shared(DraftUploads, {});
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    // A thread's own model keeps the thread's traits.
    assert.deepStrictEqual(s.current.model.optionsByModel, {});

    s.send(
      ComposerMessage.PickedModel({ provider: ProviderInstanceId.make("codex"), model: "gpt-5.5" }),
    );
    assert.deepStrictEqual(s.current.model.optionsByModel["codex::gpt-5.5"], [
      { id: "reasoningEffort", value: "xhigh" },
    ]);
    // The pick carries them, so the draft holding it keeps them across a reload.
    s.emitted(
      ComposerEvents.SelectedModel({
        provider: ProviderInstanceId.make("codex"),
        model: "gpt-5.5",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      }),
    );
    for (const pending of s.current.pending) s.keepPending(pending.command);

    // Choosing a trait remembers it for that model.
    s.send(ComposerMessage.SelectedModelOption({ id: "fastMode", value: true }));
    const saved = s.current.pending
      .map((pending) => pending.command.args as { readonly key?: string; readonly value?: string })
      .find((args) => args.key === KEY);
    assert.deepStrictEqual(JSON.parse(saved?.value ?? "null")["codex::gpt-5"], [
      { id: "fastMode", value: true },
    ]);
    // A draft holding a pick of this model keeps the traits with it.
    assert.deepStrictEqual(
      s.current.pending.find((pending) => pending.command.name === "SaveDraftPickOptions")?.command
        .args,
      {
        key: `${memoryEnvironmentId}\u0000thread-1`,
        choice: { provider: ProviderInstanceId.make("codex"), model: "gpt-5" },
        options: [{ id: "fastMode", value: true }],
      },
    );
  }),
);
