import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerDraftsEvent } from "@t3tools/contracts/composerDraft";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ComposerDrafts from "./composerDrafts.ts";
import * as Sqlite from "./persistence/Sqlite.ts";

const threadId = ThreadId.make("thread-1");

const addThread = (id: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (${id}, 'project-1', 'Thread', 'codex', 'full-access', 'default', '', '', '{}')
    `,
  );

it.layer(ComposerDrafts.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))(
  "ComposerDraftService",
  (it) => {
    it.effect("a draft saved and sent between two reads arrives as cleared", () =>
      Effect.gen(function* () {
        const drafts = yield* ComposerDrafts.ComposerDraftService;
        const sent = ThreadId.make("sent");
        const other = ThreadId.make("other");
        yield* addThread(sent);
        yield* addThread(other);
        const pull = yield* Stream.toPull(drafts.subscribe());
        assert.deepStrictEqual(yield* pull, [{ snapshot: true, drafts: [] }]);

        const typed = yield* drafts.write({ threadId: sent, text: "fix", baseRevision: 0 });
        const cleared = yield* drafts.write({
          threadId: sent,
          text: "",
          baseRevision: typed.draft.revision,
        });
        const next = yield* drafts.write({ threadId: other, text: "next", baseRevision: 0 });
        assert.deepStrictEqual(yield* pull, [
          { snapshot: false, drafts: [cleared.draft, next.draft] },
        ]);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM composer_drafts`;
      }).pipe(Effect.scoped),
    );

    it.effect("a stale device can neither overwrite a draft nor bring back a sent one", () =>
      Effect.gen(function* () {
        const drafts = yield* ComposerDrafts.ComposerDraftService;
        const sql = yield* SqlClient.SqlClient;
        yield* addThread(threadId);
        const typed = yield* drafts.write({ threadId, text: "fix the bug", baseRevision: 0 });
        assert.isTrue(typed.applied);

        const events = yield* Queue.unbounded<ComposerDraftsEvent>();
        yield* drafts.subscribe().pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        assert.deepStrictEqual(yield* Queue.take(events), {
          snapshot: true,
          drafts: [typed.draft],
        });

        const sent = yield* drafts.write({
          threadId,
          text: "",
          baseRevision: typed.draft.revision,
        });
        assert.deepStrictEqual(yield* Queue.take(events), {
          snapshot: false,
          drafts: [sent.draft],
        });
        for (const baseRevision of [0, typed.draft.revision]) {
          assert.deepStrictEqual(
            yield* drafts.write({ threadId, text: "fix the bug!", baseRevision }),
            { applied: false, draft: sent.draft },
          );
        }

        // A revision handed out again would hide the next draft from open subscriptions.
        yield* sql`DELETE FROM composer_drafts`;
        const next = yield* drafts.write({ threadId, text: "next", baseRevision: 0 });
        assert.isAbove(next.draft.revision, sent.draft.revision);
        assert.deepStrictEqual((yield* Queue.take(events)).drafts, [next.draft]);
      }).pipe(Effect.scoped),
    );

    it.effect("a new chat's draft keeps its settings until its thread exists", () =>
      Effect.gen(function* () {
        const drafts = yield* ComposerDrafts.ComposerDraftService;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM composer_drafts`;
        const chat = ThreadId.make("new-chat");
        const newChat = {
          projectId: ProjectId.make("project-1"),
          runtimeMode: "approval-required" as const,
        };
        const snapshot = Effect.scoped(
          Effect.flatMap(Stream.toPull(drafts.subscribe()), (pull) =>
            Effect.map(pull, ([event]) => event.drafts),
          ),
        );
        const refused = yield* Effect.flip(
          drafts.write({ threadId: chat, text: "hi", baseRevision: 0 }),
        );
        assert.strictEqual(refused.message, "This thread no longer exists.");

        const typed = yield* drafts.write({ threadId: chat, text: "hi", baseRevision: 0, newChat });
        assert.deepStrictEqual(typed.draft.newChat, newChat);
        assert.deepStrictEqual(yield* snapshot, [typed.draft]);

        // Another version's settings this one cannot read.
        yield* sql`UPDATE composer_drafts SET new_chat_json = '{"projectId":"project-1","runtimeMode":"later","interactionMode":"plan"}'`;
        assert.deepStrictEqual(yield* snapshot, [
          { ...typed.draft, newChat: { ...newChat, interactionMode: "plan" as const } },
        ]);

        yield* addThread(chat);
        const { newChat: _newChat, ...threadDraft } = typed.draft;
        assert.deepStrictEqual(yield* snapshot, [threadDraft]);
        const sent = yield* drafts.write({
          threadId: chat,
          text: "",
          baseRevision: typed.draft.revision,
        });
        assert.isTrue(sent.applied);
        assert.deepStrictEqual(yield* snapshot, []);
      }),
    );
  },
);
