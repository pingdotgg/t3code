import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { Story } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { ComposerEvents, ComposerMessage, ComposerNoDeps } from "./Composer.ts";
import { DismissedProviderStatuses } from "./composer/composerState.ts";
import type { ProviderStatusNotice } from "../domain/composer/composerSchemas.ts";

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
    const s = Story.start(ComposerNoDeps, props).shared(DismissedProviderStatuses, [
      "local:claude:broken",
    ]);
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
    const next = Story.start(ComposerNoDeps, props);
    assert.notProperty(next.current.model, "dismissedProviderStatus");
  }),
);

it.effect("a parent's ask edits the draft once and is acknowledged by its seq", () =>
  Effect.gen(function* () {
    const s = Story.start(ComposerNoDeps, props);
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("settings").keepPending("catalog").keepPending("notices");
    s.send(ComposerMessage.ReceivedInsert({ seq: 3, text: "Review this" }));
    assert.strictEqual(s.current.model.draft, "Review this");
    // The parent clears its ask on this, so a remounted composer has nothing to insert again.
    s.emitted(ComposerEvents.HandledRequest({ seq: 3 }));
  }),
);
