import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { layerStorage } from "../../services/connection/platform.ts";
import { commentDraftKey, commentDrafts } from "../issue/issueCommentDrafts.ts";
import { DraftPendingKeys, pendingKeyOwnersAtom } from "./pendingKeys.ts";

const removed = EnvironmentId.make("studio");
const kept = EnvironmentId.make("laptop");

const DRAFTS_KEY = "t3code:composer-drafts:v1";
const draftThread = (environmentId: string, threadId: string) => ({
  threadId,
  environmentId,
  projectId: "p",
  createdAt: "2026-12-22T00:00:00.000Z",
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  envMode: "local",
  startFromOrigin: false,
  promotedTo: null,
});
// As apps/web's composer draft store saves it: drafts by scoped thread key or draft id.
const seeded: Record<string, string> = {
  [DRAFTS_KEY]: JSON.stringify({
    state: {
      draftsByThreadKey: {
        "studio:thread-1": { prompt: "on studio", attachments: [], runtimeMode: "auto" },
        "draft-studio": { prompt: "new on studio", attachments: [] },
        "laptop:thread-1": { prompt: "on laptop", attachments: [], runtimeMode: "full-access" },
        "draft-laptop": { prompt: "new on laptop", attachments: [] },
      },
      draftThreadsByThreadKey: {
        "draft-studio": draftThread("studio", "thread-studio"),
        "draft-laptop": draftThread("laptop", "thread-laptop"),
      },
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    },
    version: 9,
  }),
};

it.live(
  "removing a machine drops its unsent composer and issue comment drafts and pasted keys, as apps/web",
  () =>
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

      // Pasted keys live only in memory: a thread draft holding nothing else, and a new draft.
      const registry = yield* AtomRegistry.AtomRegistry;
      const key = {
        id: 1,
        name: "OPENAI_API_KEY",
        value: Redacted.make("sk-test"),
        text: Redacted.make("OPENAI_API_KEY=sk-test"),
      };
      for (const owner of ["studio\u0000thread-2", "draft:draft-studio", "laptop\u0000thread-1"]) {
        registry.set(DraftPendingKeys.family(owner), [key]);
      }

      yield* (yield* Persistence.EnvironmentOwnedDataCleanup).clear(removed);

      assert.deepStrictEqual(registry.get(pendingKeyOwnersAtom), ["laptop\u0000thread-1"]);

      const left = JSON.parse(window.localStorage.getItem(DRAFTS_KEY) ?? "null").state;
      assert.deepStrictEqual(Object.keys(left.draftsByThreadKey), [
        "laptop:thread-1",
        "draft-laptop",
      ]);
      assert.deepStrictEqual(Object.keys(left.draftThreadsByThreadKey), ["draft-laptop"]);
      assert.deepStrictEqual([...commentDrafts.keys()], [commentDraftKey(kept, "issue-1")]);
    }).pipe(
      Effect.provide(layerStorage.pipe(Layer.provideMerge(AtomRegistry.layer))),
      Effect.scoped,
    ),
);
