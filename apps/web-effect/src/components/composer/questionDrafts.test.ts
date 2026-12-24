import { threadKey } from "@t3tools/client-runtime/state/entities";
import { makeThreadRequestsResolvedAnnouncer } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { PendingQuestion } from "../../model.ts";
import {
  addQuestionTranscript,
  PendingQuestionDrafts,
  withQuestionDraft,
} from "./questionDrafts.ts";

const environmentId = EnvironmentId.make("local");
const threadId = ThreadId.make("thread-1");
const requestId = RuntimeRequestId.make("req-1");
const pendingQuestion: PendingQuestion = {
  requestId,
  dismissible: true,
  canRespond: true,
  questions: [
    {
      id: "db",
      header: "Database",
      question: "Which database?",
      options: [{ label: "SQLite", description: "SQLite option", value: "SQLite" }],
      multiSelect: false,
      allowCustomAnswer: true,
    },
  ],
};

// A dictation can finish after its composer left; the question's resolution can arrive from
// another device at any point around it.
it.effect("keeps a late transcript for a question until the question is answered", () =>
  Effect.gen(function* () {
    const key = threadKey({ environmentId, threadId });
    const registry = yield* AtomRegistry.AtomRegistry;
    const drafts = PendingQuestionDrafts.family(key);
    registry.update(drafts, (stored) => withQuestionDraft(stored, pendingQuestion, null));
    // The suggested answer is empty, so the transcript is the whole answer.
    assert.isTrue(yield* addQuestionTranscript(key, requestId, "db", "Postgres"));
    assert.isTrue(yield* addQuestionTranscript(key, requestId, "db", "please"));
    assert.strictEqual(
      registry.get(drafts)[requestId]?.draft?.answers["db"]?.customAnswer,
      "Postgres please",
    );

    const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
    announce([{ id: requestId, status: "pending" }]);
    assert.isDefined(registry.get(drafts)[requestId]);
    announce([{ id: requestId, status: "resolved" }]);
    assert.deepStrictEqual(registry.get(drafts), {});
    assert.isFalse(yield* addQuestionTranscript(key, requestId, "db", "late"));
  }).pipe(Effect.provide(AtomRegistry.layer)),
);
