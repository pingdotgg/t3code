import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import {
  ComposerEvents,
  ComposerMessage,
  ComposerNoDeps,
  LoadComposerState,
  SendPrompt,
} from "./Composer.ts";
import { DismissedProviderStatuses } from "./composer/composerState.ts";
import type { ProviderStatusNotice, SendPromptInput } from "../domain/composer/composerSchemas.ts";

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

describe("Composer send", () => {
  // Drafts the user types, submits, and the send's two outcomes, in every order up to `depth`.
  const moves = {
    messages: [
      ComposerMessage.UpdatedDraft({ value: "Ship it" }),
      ComposerMessage.UpdatedDraft({ value: "And the tests" }),
      ComposerMessage.PressedSend({ alternate: false }),
    ],
    commands: [
      // The draft and stash load `init` starts finds nothing saved.
      [
        LoadComposerState,
        {
          success: () => [
            ComposerMessage.CompletedLoadComposerState({
              draft: null,
              stash: [],
              voiceAvailable: false,
            }),
          ],
        },
      ],
      [
        SendPrompt,
        {
          success: ({ input }: { readonly input: SendPromptInput }) => [
            Component.noop,
            ComposerMessage.FailedSend({
              message: "offline",
              text: input.text,
              attachments: [...input.attachments],
              previews: {},
            }),
          ],
        },
      ],
    ],
  } as const;

  it("a failed send restores its text only into an empty draft, and never loses what was typed", () => {
    let failedSends = 0;
    const explored = Story.explore(ComposerNoDeps, props, {
      ...moves,
      transition: ({ before, after, message }) => {
        if (message._tag === "FailedSend") {
          failedSends++;
          assert.strictEqual(after.draft, before.draft === "" ? message.text : before.draft);
        }
        if (message._tag === "PressedSend" && before.draft.trim() !== "") {
          // The draft clears as its send starts; the text now rides in the pending send.
          assert.strictEqual(after.draft, "");
        }
      },
      depth: 5,
    });
    // The search reached failed sends; a send blocked before it starts would pass vacuously.
    assert.isAbove(failedSends, 0);
    assert.isAbove(explored.states, 100);
  });
});

it("a recalled prompt brings back the threads it linked", () => {
  const linked = { threadId: ThreadId.make("thread-2"), title: "Fix the build" };
  const s = Story.start(ComposerNoDeps, {
    ...props,
    promptHistory: ["Compare with @thread", "Ship it"],
    promptHistoryMentions: [[linked], []],
  });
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
