import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { historyLimits } from "../CorePolicy.ts";
import * as SpacesSql from "../SpacesSql.ts";
import { exec } from "./Databases.testkit.ts";
import { pageStatesBetween } from "./RevisionDiff.ts";
import {
  block,
  blockMoveIntent,
  boot,
  childPage,
  env,
  fixture,
  parseJson,
  recoveryIntent,
  rootPage,
} from "./Spaces.testkit.ts";

type Booted = Effect.Success<ReturnType<typeof boot>>;

const text = (id: string, n: number, content: string, parent: C.SpaceBlockId | null = null) => ({
  ...block(id, n, parent),
  content: { runs: [{ text: content, marks: [] }] },
});
const insert = (...blocks: readonly C.SpaceBlock[]) =>
  blocks.map((value) => ({ kind: "insert", block: value }) as const);
const bid = C.SpaceBlockId.make;

const diff = (booted: Booted, fromRevision: number, toRevision?: number) =>
  booted.service.diffPageRevisions({
    ...env,
    pageId: booted.page.id,
    fromRevision,
    ...(toRevision === undefined ? {} : { toRevision }),
  });
const ready = Effect.fnUntraced(function* (result: C.SpacePageRevisionDiffResult) {
  if (result.status !== "ready") return yield* Effect.die("Expected a ready diff");
  return result;
});
const restore = (booted: Booted, mutationId: string, revision: number, expectedRevision: number) =>
  booted.service.restorePageRevision({
    ...booted.common,
    mutationId: C.SpaceMutationId.make(mutationId),
    pageId: booted.page.id,
    revision,
    expectedRevision,
  });
const body = Effect.fnUntraced(function* (booted: Booted) {
  const { page } = yield* booted.service.getPage({ ...env, pageId: booted.page.id });
  return (yield* booted.service.readBlocks({
    ...env,
    pageId: booted.page.id,
    revision: page.revision,
  })).blocks;
});
const sides = (change: Pick<C.SpaceRevisionBlockChange, "blockId" | "before" | "after">) =>
  parseJson(JSON.stringify([change.blockId, change.before, change.after]));
const content = (value: C.SpaceBlock | undefined) =>
  parseJson(JSON.stringify(value?.content ?? null));
const shape = (blocks: readonly C.SpaceBlock[]) =>
  blocks.map((value) => [value.type, JSON.stringify(value.content)]);

it.layer(NodeServices.layer)("Spaces version history", (it) => {
  it.effect("diffs two edits as changed, removed and added blocks", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* boot();
        const { service, request } = booted;
        yield* service.applyBlockBatch(
          request("one", 0, insert(text("a", 1, "a"), text("b", 2, "b"), text("c", 3, "c"))),
        );
        yield* service.applyBlockBatch(
          request("two", 1, [
            { kind: "replace", block: text("b", 2, "b2") },
            { kind: "delete", blockId: bid("c") },
            ...insert(text("d", 4, "d")),
          ]),
        );
        const result = yield* ready(yield* diff(booted, 1));
        assert.equal(result.toRevision, 2);
        assert.equal(result.total, 3);
        assert.isFalse(result.truncated);
        assert.deepEqual(
          result.changes.map((change) => [change.blockId, change.change]),
          [
            ["b", "changed"],
            ["c", "removed"],
            ["d", "added"],
          ],
        );
        assert.deepEqual(result.changes[0]?.before, text("b", 2, "b"));
        assert.deepEqual(result.changes[0]?.after, text("b", 2, "b2"));
        assert.equal(result.changes[1]?.after, null);
        assert.deepEqual(result.changes[1]?.before, text("c", 3, "c"));
        assert.equal(result.changes[2]?.before, null);
      }),
    ),
  );

  it.effect("reconstructs both sides when the range ends before the current revision", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* boot();
        const { service, request } = booted;
        yield* service.applyBlockBatch(
          request("one", 0, insert(text("a", 1, "a"), text("b", 2, "b"))),
        );
        yield* service.applyBlockBatch(
          request("two", 1, [{ kind: "replace", block: text("b", 2, "b2") }]),
        );
        yield* service.applyBlockBatch(
          request("three", 2, [
            { kind: "replace", block: text("b", 2, "b3") },
            { kind: "replace", block: text("a", 1, "a3") },
          ]),
        );
        const middle = yield* ready(yield* diff(booted, 1, 2));
        assert.deepEqual(
          middle.changes.map((change) => sides(change)),
          [sides({ blockId: bid("b"), before: text("b", 2, "b"), after: text("b", 2, "b2") })],
        );
        const last = yield* ready(yield* diff(booted, 2));
        assert.deepEqual(
          last.changes.map((change) => sides(change)),
          [
            sides({ blockId: bid("a"), before: text("a", 1, "a"), after: text("a", 1, "a3") }),
            sides({ blockId: bid("b"), before: text("b", 2, "b2"), after: text("b", 2, "b3") }),
          ],
        );
      }),
    ),
  );

  it.effect("ignores a title-only revision", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* boot();
        const { service, request, common, page } = booted;
        yield* service.applyBlockBatch(request("one", 0, insert(text("a", 1, "a"))));
        yield* service.updatePage({
          ...common,
          mutationId: "rename",
          pageId: page.id,
          baseRevision: 1,
          title: "Renamed",
        });
        const result = yield* ready(yield* diff(booted, 1));
        assert.equal(result.toRevision, 2);
        assert.deepEqual(result.changes, []);
      }),
    ),
  );

  it.effect("reports expired history and bad ranges as unavailable", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const booted = yield* boot();
        const { service, request, page } = booted;
        yield* service.applyBlockBatch(request("one", 0, insert(text("a", 1, "a"))));
        yield* service.applyBlockBatch(
          request("two", 1, [{ kind: "replace", block: text("a", 1, "a2") }]),
        );
        yield* service.applyBlockBatch(
          request("three", 2, [{ kind: "replace", block: text("a", 1, "a3") }]),
        );
        assert.deepEqual(yield* diff(booted, 3), {
          status: "unavailable",
          pageId: page.id,
          reason: "invalid_range",
        });
        assert.deepEqual(yield* diff(booted, 1, 9), {
          status: "unavailable",
          pageId: page.id,
          reason: "invalid_range",
        });
        yield* exec(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DELETE FROM spaces_revisions WHERE to_revision = 2`;
          }),
        );
        assert.deepEqual(yield* diff(booted, 0), {
          status: "unavailable",
          pageId: page.id,
          reason: "expired",
        });
        assert.equal((yield* diff(booted, 2)).status, "ready");
      }),
    ),
  );

  it.effect("marks a block that left the page as moved", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* boot();
        const { service, request, common, page, library } = booted;
        yield* service.applyBlockBatch(
          request("one", 0, insert(text("a", 1, "a"), text("m", 2, "m"))),
        );
        const other = yield* rootPage(service, common, library.defaultSpaceId, "other");
        const input = yield* blockMoveIntent(
          service,
          common,
          page.id,
          [bid("m")],
          { pageId: other.id, parentId: null, beforeBlockId: null },
          "move",
        );
        assert.equal((yield* service.moveBlocks(input)).status, "saved");
        const result = yield* ready(yield* diff(booted, 1));
        assert.deepEqual(
          result.changes.map((change) => `${change.blockId} ${change.change} ${change.after}`),
          ["m moved null"],
        );
        assert.deepEqual(result.changes[0]?.before, text("m", 2, "m"));
      }),
    ),
  );

  it.effect("cuts the diff at 200 changes and says so", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* boot();
        const { service, request } = booted;
        for (let batch = 0; batch < 5; batch++)
          yield* service.applyBlockBatch(
            request(
              `many-${batch}`,
              batch,
              insert(
                ...Array.from({ length: 50 }, (_, i) =>
                  text(`n-${batch}-${i}`, batch * 50 + i + 1, "x"),
                ),
              ),
            ),
          );
        const result = yield* ready(yield* diff(booted, 0));
        assert.equal(result.total, 250);
        assert.lengthOf(result.changes, C.SPACE_REVISION_DIFF_MAX_CHANGES);
        assert.isTrue(result.truncated);
      }),
    ),
  );

  it.effect("restores edited, added and deleted blocks as one new revision and can be undone", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* boot();
        const { service, request, common, page, library } = booted;
        yield* service.applyBlockBatch(
          request("one", 0, [
            ...insert(
              text("p", 1, "p"),
              { ...block("t", 2), type: "toggle" },
              text("k", 1, "k", bid("t")),
            ),
            ...insert(text("m", 3, "m")),
          ]),
        );
        const target = 1;
        yield* childPage(service, common, page.id, "child");
        const other = yield* rootPage(service, common, library.defaultSpaceId, "other");
        const moveInput = yield* blockMoveIntent(
          service,
          common,
          page.id,
          [bid("m")],
          { pageId: other.id, parentId: null, beforeBlockId: null },
          "move-m",
        );
        assert.equal((yield* service.moveBlocks(moveInput)).status, "saved");
        const current = (yield* service.getPage({ ...env, pageId: page.id })).page.revision;
        yield* service.applyBlockBatch(
          request("edit", current, [
            { kind: "replace", block: text("p", 1, "edited") },
            ...insert(text("n", 4, "n")),
            { kind: "delete", blockId: bid("k") },
            { kind: "delete", blockId: bid("t") },
          ]),
        );
        const beforeRestore = (yield* service.getPage({ ...env, pageId: page.id })).page.revision;
        const edited = shape(yield* body(booted));

        const result = yield* restore(booted, "restore", target, beforeRestore);
        assert.deepEqual(result, {
          status: "saved",
          mutationId: "restore",
          receiptEpoch: common.receiptEpoch,
          pageId: page.id,
          revision: beforeRestore + 1,
          restored: 4,
          skipped: 2,
        });
        const restored = yield* body(booted);
        assert.deepEqual(
          content(restored.find((value) => value.id === "p")),
          content(text("p", 1, "p")),
        );
        assert.isUndefined(restored.find((value) => value.id === "n"));
        const toggle = restored.find((value) => value.type === "toggle");
        assert.isDefined(toggle);
        assert.notEqual(toggle?.id, "t");
        const kid = restored.find((value) => value.parentId === toggle?.id);
        assert.deepEqual(content(kid), content(text("k", 1, "k")));
        assert.isUndefined(restored.find((value) => value.id === "m"));
        assert.isDefined(restored.find((value) => value.type === "child_page"));

        const listed = yield* service.listPageRevisions({ ...env, pageId: page.id });
        assert.equal(listed.entries[0]?.revision, beforeRestore + 1);
        assert.deepEqual(listed.entries[0]?.actor, { kind: "user" });
        assert.equal(listed.entries[0]?.blockCount, 4);

        const replayed = yield* restore(booted, "restore", target, beforeRestore);
        assert.deepEqual(replayed, result);

        yield* restore(booted, "undo", beforeRestore, beforeRestore + 1);
        assert.deepEqual(shape(yield* body(booted)), edited);
      }),
    ),
  );

  it.effect("refuses a stale view, a trashed page and a missing history", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* boot();
        const { service, request, common, page } = booted;
        yield* service.applyBlockBatch(request("one", 0, insert(text("a", 1, "a"))));
        yield* service.applyBlockBatch(
          request("two", 1, [{ kind: "replace", block: text("a", 1, "a2") }]),
        );
        const stale = yield* Effect.flip(restore(booted, "stale", 1, 1));
        assert.deepEqual(stale, new C.SpaceCursorStaleError({ revision: 2 }));
        const same = yield* Effect.flip(restore(booted, "same", 2, 2));
        assert.deepEqual(same, new C.SpaceValidationError({ reason: "invalid_recovery_state" }));
        yield* service.trashPage(yield* recoveryIntent(service, common, page.id, "trash", "trash"));
        const trashed = yield* Effect.flip(restore(booted, "trashed", 1, 2));
        assert.deepEqual(trashed, new C.SpaceValidationError({ reason: "trashed" }));
      }),
    ),
  );

  it.effect("passes the mutation node limit through when too many blocks would change", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* boot();
        const { service, request } = booted;
        for (let batch = 0; batch < 2; batch++)
          yield* service.applyBlockBatch(
            request(
              `bulk-${batch}`,
              batch,
              insert(
                ...Array.from({ length: 60 }, (_, i) =>
                  text(`b-${batch}-${i}`, batch * 60 + i + 1, "x"),
                ),
              ),
            ),
          );
        const failure = yield* Effect.flip(restore(booted, "bulk", 0, 2));
        assert.equal(failure._tag, "SpaceLimitExceededError");
        if (failure._tag === "SpaceLimitExceededError")
          assert.equal(failure.limit, "maxMutationNodes");
      }),
    ),
  );

  it.effect("limits a comparison to the requested blocks", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const booted = yield* boot();
        const { service, request, page } = booted;
        yield* service.applyBlockBatch(
          request("one", 0, insert(text("a", 1, "a"), text("b", 2, "b"))),
        );
        yield* service.applyBlockBatch(
          request("two", 1, [
            { kind: "replace", block: text("a", 1, "a2") },
            { kind: "replace", block: text("b", 2, "b2") },
          ]),
        );
        const states = yield* exec(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* pageStatesBetween({
              pageId: page.id,
              from: 1,
              to: 2,
              nowMs: 0,
              only: new Set(["b"]),
            }).pipe(Effect.provideService(SpacesSql.SpacesSql, sql));
          }),
        );
        assert.equal(states.status, "ready");
        if (states.status === "ready")
          assert.deepEqual(
            states.changes.map((change) => change.blockId),
            ["b"],
          );
      }),
    ),
  );

  it.effect("keeps history only for what retention keeps", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* boot();
        const { service, request } = booted;
        yield* service.applyBlockBatch(request("one", 0, insert(text("a", 1, "a"))));
        yield* service.applyBlockBatch(
          request("two", 1, [{ kind: "replace", block: text("a", 1, "a2") }]),
        );
        yield* TestClock.adjust(historyLimits.retentionMs + 1);
        assert.equal((yield* diff(booted, 0)).status, "unavailable");
      }),
    ),
  );
});
