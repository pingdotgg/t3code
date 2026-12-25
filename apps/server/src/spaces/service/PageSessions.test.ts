import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { withSpaceActor } from "../Actor.ts";
import { block, boot, env, fixture, recoveryIntent } from "./Spaces.testkit.ts";

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const agentA: C.SpaceActor = { kind: "agent", threadId: threadA };

const insert = (id: string) => [{ kind: "insert", block: block(id, 1) } as const];
const edit = (id: string, text: string) => [
  {
    kind: "replace",
    block: { ...block(id, 1), content: { runs: [{ text, marks: [] }] } },
  } as const,
];

it.layer(NodeServices.layer)("Spaces page sessions", (it) => {
  it.effect("notes edited for agent revisions only", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, page, request } = yield* boot();
        yield* service.applyBlockBatch(request("seed", 0, insert("a")));
        yield* service.applyBlockBatch(request("user", 1, edit("a", "user")));
        assert.deepEqual((yield* service.listPageSessions({ ...env, pageId: page.id })).items, []);
        yield* TestClock.adjust(1000);
        yield* service
          .applyBlockBatch(request("agent", 2, edit("a", "agent")))
          .pipe(withSpaceActor(agentA));
        yield* service
          .applyBlockBatch(request("outside", 3, edit("a", "outside")))
          .pipe(withSpaceActor({ kind: "agent", label: "Outside client" }));
        const listed = yield* service.listPageSessions({ ...env, pageId: page.id });
        assert.deepEqual(listed.items, [
          {
            pageId: page.id,
            threadId: threadA,
            reasons: ["edited"],
            lastAt: DateTime.formatIso(DateTime.makeUnsafe(1000)),
          },
        ]);
      }),
    ),
  );

  it.effect("notes comment when a comment is sent to a session", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* boot();
        const { service, page, request, common } = booted;
        yield* service.applyBlockBatch(request("seed", 0, insert("a")));
        const created = yield* service.createCommentThread({
          ...common,
          mutationId: C.SpaceMutationId.make("comment"),
          pageId: page.id,
          blockId: C.SpaceBlockId.make("a"),
          anchor: { kind: "block" },
          body: [{ text: "hi", marks: [] }],
        });
        yield* service.recordCommentDispatch({
          ...env,
          commentId: created.commentId!,
          projectId: ProjectId.make("project"),
          threadId: threadB,
          messageId: "message-1",
          runId: RunId.make("run-1"),
          mode: "edit",
          status: "queued",
        });
        const listed = yield* service.listPageSessions({ ...env, pageId: page.id });
        assert.deepEqual(
          listed.items.map((item) => [item.threadId, item.reasons]),
          [[threadB, ["comment"]]],
        );
      }),
    ),
  );

  it.effect("notes referenced, skips unknown pages and accumulates reasons on one row", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, page, request } = yield* boot();
        yield* service.applyBlockBatch(request("seed", 0, insert("a")));
        yield* service.recordPageReferences({
          ...env,
          threadId: threadA,
          pageIds: [page.id, C.SpacePageId.make("missing-page")],
        });
        yield* TestClock.adjust(500);
        yield* service
          .applyBlockBatch(request("agent", 1, edit("a", "agent")))
          .pipe(withSpaceActor(agentA));
        const listed = yield* service.listPageSessions({ ...env, pageId: page.id });
        assert.deepEqual(
          listed.items.map((item) => [item.threadId, item.reasons, item.lastAt]),
          [[threadA, ["referenced", "edited"], DateTime.formatIso(DateTime.makeUnsafe(500))]],
        );
        const byThread = yield* service.listPageSessions({ ...env, threadId: threadA });
        assert.deepEqual(byThread, listed);
        const missing = yield* Effect.flip(
          service.listPageSessions({ ...env, pageId: C.SpacePageId.make("missing-page") }),
        );
        assert.equal(missing._tag, "SpaceNotFoundError");
      }),
    ),
  );

  it.effect("keeps the newest 50 sessions of a page, newest first", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, page } = yield* boot();
        for (let index = 0; index < C.SPACE_PAGE_SESSIONS_MAX + 3; index++) {
          yield* TestClock.adjust(10);
          yield* service.recordPageReferences({
            ...env,
            threadId: ThreadId.make(`thread-${index}`),
            pageIds: [page.id],
          });
        }
        const listed = yield* service.listPageSessions({ ...env, pageId: page.id });
        assert.lengthOf(listed.items, C.SPACE_PAGE_SESSIONS_MAX);
        assert.equal(listed.items[0]?.threadId, ThreadId.make("thread-52"));
        assert.equal(listed.items.at(-1)?.threadId, ThreadId.make("thread-3"));
      }),
    ),
  );

  it.effect("lists by thread and drops the rows when the page is permanently deleted", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, page, common } = yield* boot();
        yield* service.recordPageReferences({ ...env, threadId: threadA, pageIds: [page.id] });
        assert.lengthOf((yield* service.listPageSessions({ ...env, threadId: threadA })).items, 1);
        yield* service.trashPage(yield* recoveryIntent(service, common, page.id, "trash", "trash"));
        assert.lengthOf((yield* service.listPageSessions({ ...env, pageId: page.id })).items, 1);
        yield* service.permanentlyDeletePage(
          yield* recoveryIntent(service, common, page.id, "permanentlyDelete", "purge"),
        );
        assert.deepEqual(
          (yield* service.listPageSessions({ ...env, threadId: threadA })).items,
          [],
        );
      }),
    ),
  );
});
