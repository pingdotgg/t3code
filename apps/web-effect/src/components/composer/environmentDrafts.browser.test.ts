import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { layerStorage } from "../../services/connection/platform.ts";
import { commentDraftKey, commentDrafts } from "../issue/issueCommentDrafts.ts";

const removed = EnvironmentId.make("studio");
const kept = EnvironmentId.make("laptop");

const seeded: Record<string, string> = {
  "t3code.effect.draft.studio\u0000thread-1": '{"text":"on studio","attachments":[]}',
  "t3code.effect.reviewComments:studio\u0000thread-1": "[]",
  "t3code.effect.draftContext.studio\u0000thread-1":
    '{"annotations":[],"threadMentions":[],"replyTo":null}',
  "t3code.effect.draftContext.draft:draft-studio":
    '{"annotations":[],"threadMentions":[],"replyTo":null}',
  "t3code.effect.draftSession.draft-studio": '{"environmentId":"studio","projectId":"p"}',
  "t3code.effect.draft.draft:draft-studio": '{"text":"new on studio","attachments":[]}',
  "t3code.effect.draft.laptop\u0000thread-1": '{"text":"on laptop","attachments":[]}',
  "t3code.effect.draftSession.draft-laptop": '{"environmentId":"laptop","projectId":"p"}',
  "t3code.effect.draft.draft:draft-laptop": '{"text":"new on laptop","attachments":[]}',
  "t3code.effect.composer.runtimeModes":
    '{"studio\\u0000thread-1":"auto","laptop\\u0000thread-1":"full-access"}',
};

it.live("removing a machine drops its unsent composer and issue comment drafts, as apps/web", () =>
  Effect.gen(function* () {
    for (const [key, value] of Object.entries(seeded)) window.localStorage.setItem(key, value);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const key of Object.keys(seeded)) window.localStorage.removeItem(key);
        commentDrafts.clear();
      }),
    );
    commentDrafts.set(commentDraftKey(removed, "issue-1"), { body: "gone", audience: "public" });
    commentDrafts.set(commentDraftKey(kept, "issue-1"), { body: "kept", audience: "public" });

    yield* (yield* Persistence.EnvironmentOwnedDataCleanup).clear(removed);

    const left = Object.keys(seeded).filter((key) => window.localStorage.getItem(key) !== null);
    assert.deepStrictEqual(left, [
      "t3code.effect.draft.laptop\u0000thread-1",
      "t3code.effect.draftSession.draft-laptop",
      "t3code.effect.draft.draft:draft-laptop",
      "t3code.effect.composer.runtimeModes",
    ]);
    assert.deepStrictEqual(
      JSON.parse(window.localStorage.getItem("t3code.effect.composer.runtimeModes") ?? "null"),
      { "laptop\u0000thread-1": "full-access" },
    );
    assert.deepStrictEqual([...commentDrafts.keys()], [commentDraftKey(kept, "issue-1")]);
  }).pipe(Effect.provide(layerStorage), Effect.scoped),
);
