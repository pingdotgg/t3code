import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { withSpaceActor } from "../Actor.ts";
import { exec } from "./Databases.testkit.ts";
import { block, boot, env, fixture } from "./Spaces.testkit.ts";

type Booted = Effect.Success<ReturnType<typeof boot>>;

const agent: C.SpaceActor = { kind: "agent", threadId: ThreadId.make("thread-1") };
const bid = C.SpaceBlockId.make;
const text = (id: string, n: number, content: string, parent: C.SpaceBlockId | null = null) => ({
  ...block(id, n, parent),
  content: { runs: [{ text: content, marks: [] }] },
});
const insert = (...blocks: readonly C.SpaceBlock[]) =>
  blocks.map((value) => ({ kind: "insert", block: value }) as const);

const body = Effect.fnUntraced(function* (booted: Booted) {
  const { page } = yield* booted.service.getPage({ ...env, pageId: booted.page.id });
  return (yield* booted.service.readBlocks({
    ...env,
    pageId: booted.page.id,
    revision: page.revision,
  })).blocks;
});
const revision = (booted: Booted) =>
  booted.service
    .getPage({ ...env, pageId: booted.page.id })
    .pipe(Effect.map(({ page }) => page.revision));
const firstText = (value: C.SpaceBlock) => {
  const content: unknown = value.content;
  if (typeof content !== "object" || content === null || !("runs" in content)) return undefined;
  const { runs } = content;
  if (!Array.isArray(runs)) return undefined;
  const first: unknown = runs[0];
  return typeof first === "object" && first !== null && "text" in first ? first.text : undefined;
};
const textOf = (blocks: readonly C.SpaceBlock[], id: string) =>
  blocks.filter((value) => value.id === id).map(firstText)[0];
const reject = (
  booted: Booted,
  mutationId: string,
  input: {
    readonly revision: number;
    readonly expectedRevision: number;
    readonly throughRevision?: number;
    readonly blockIds?: readonly string[];
  },
) =>
  booted.service.restorePageRevision({
    ...booted.common,
    mutationId: C.SpaceMutationId.make(mutationId),
    pageId: booted.page.id,
    ...input,
    ...(input.blockIds ? { blockIds: input.blockIds.map((id) => bid(id)) } : {}),
  });

// user writes a, b, d (revision 1); the agent edits a and adds c with child c1 (2), then deletes b (3); the user edits d (4).
const run = Effect.fnUntraced(function* () {
  const booted = yield* boot();
  const { service, request } = booted;
  yield* service.applyBlockBatch(
    request("one", 0, insert(text("a", 1, "a"), text("b", 2, "b"), text("d", 4, "d"))),
  );
  yield* service
    .applyBlockBatch(
      request("agent-one", 1, [
        { kind: "replace", block: text("a", 1, "a-agent") },
        ...insert({ ...block("c", 3), type: "toggle" }, text("c1", 1, "c1", bid("c"))),
      ]),
    )
    .pipe(withSpaceActor(agent));
  yield* service
    .applyBlockBatch(request("agent-two", 2, [{ kind: "delete", blockId: bid("b") }]))
    .pipe(withSpaceActor(agent));
  yield* service.applyBlockBatch(
    request("user-d", 3, [{ kind: "replace", block: text("d", 4, "d-user") }]),
  );
  return booted;
});

it.layer(NodeServices.layer)("Spaces agent review rejects", (it) => {
  it.effect("rejects one block of the run and leaves everything else alone", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* run();
        const result = yield* reject(booted, "reject-a", {
          revision: 1,
          throughRevision: 3,
          expectedRevision: 4,
          blockIds: ["a"],
        });
        assert.equal(result.status, "saved");
        if (result.status !== "saved") return;
        assert.equal(result.restored, 1);
        assert.equal(result.skipped, 0);
        assert.equal(result.revision, 5);
        const blocks = yield* body(booted);
        assert.equal(textOf(blocks, "a"), "a");
        assert.equal(textOf(blocks, "d"), "d-user");
        assert.isDefined(blocks.find((value) => value.id === "c"));
        assert.isDefined(blocks.find((value) => value.id === "c1"));
        assert.isUndefined(blocks.find((value) => value.id === "b"));
        const listed = yield* booted.service.listPageRevisions({
          ...env,
          pageId: booted.page.id,
        });
        assert.deepEqual(listed.entries[0]?.actor, { kind: "user" });
      }),
    ),
  );

  it.effect("skips a container without its children and deletes both together", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* run();
        const alone = yield* reject(booted, "reject-c", {
          revision: 1,
          throughRevision: 3,
          expectedRevision: 4,
          blockIds: ["c"],
        });
        assert.equal(alone.status, "saved");
        if (alone.status === "saved") {
          assert.equal(alone.restored, 0);
          assert.equal(alone.skipped, 1);
          assert.equal(alone.revision, 4);
        }
        const both = yield* reject(booted, "reject-both", {
          revision: 1,
          throughRevision: 3,
          expectedRevision: 4,
          blockIds: ["c", "c1"],
        });
        assert.equal(both.status, "saved");
        if (both.status === "saved") assert.equal(both.restored, 2);
        const blocks = yield* body(booted);
        assert.isUndefined(blocks.find((value) => value.id === "c"));
        assert.isUndefined(blocks.find((value) => value.id === "c1"));
      }),
    ),
  );

  it.effect("rejects the whole run, bringing deleted blocks back and sparing later edits", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* run();
        const result = yield* reject(booted, "reject-all", {
          revision: 1,
          throughRevision: 3,
          expectedRevision: 4,
        });
        assert.equal(result.status, "saved");
        if (result.status === "saved") {
          assert.equal(result.restored, 4);
          assert.equal(result.skipped, 0);
        }
        const blocks = yield* body(booted);
        assert.equal(textOf(blocks, "a"), "a");
        assert.equal(textOf(blocks, "d"), "d-user");
        assert.isUndefined(blocks.find((value) => value.id === "c"));
        assert.isUndefined(blocks.find((value) => value.id === "c1"));
        const back = blocks.find((value) => firstText(value) === "b");
        assert.isDefined(back);
        assert.notEqual(back?.id, "b");
        assert.equal(back?.order, text("b", 2, "b").order);
      }),
    ),
  );

  it.effect("skips a block the user edited after the run and applies the rest", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* run();
        yield* booted.service.applyBlockBatch(
          booted.request("user-a", 4, [{ kind: "replace", block: text("a", 1, "a-user") }]),
        );
        const only = yield* reject(booted, "reject-a", {
          revision: 1,
          throughRevision: 3,
          expectedRevision: 5,
          blockIds: ["a"],
        });
        assert.equal(only.status, "saved");
        if (only.status === "saved") {
          assert.equal(only.restored, 0);
          assert.equal(only.skipped, 1);
          assert.equal(only.revision, 5);
        }
        assert.equal(textOf(yield* body(booted), "a"), "a-user");
        const all = yield* reject(booted, "reject-all", {
          revision: 1,
          throughRevision: 3,
          expectedRevision: 5,
        });
        assert.equal(all.status, "saved");
        if (all.status === "saved") {
          assert.equal(all.restored, 3);
          assert.equal(all.skipped, 1);
        }
        const blocks = yield* body(booted);
        assert.equal(textOf(blocks, "a"), "a-user");
        assert.isUndefined(blocks.find((value) => value.id === "c"));
      }),
    ),
  );

  it.effect("undoes a reject by restoring the revision it wrote", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* run();
        const rejected = yield* reject(booted, "reject-a", {
          revision: 1,
          throughRevision: 3,
          expectedRevision: 4,
          blockIds: ["a"],
        });
        assert.equal(rejected.status, "saved");
        if (rejected.status !== "saved") return;
        const undone = yield* reject(booted, "undo", {
          revision: rejected.revision - 1,
          throughRevision: rejected.revision,
          expectedRevision: rejected.revision,
        });
        assert.equal(undone.status, "saved");
        assert.equal(textOf(yield* body(booted), "a"), "a-agent");
      }),
    ),
  );

  it.effect("treats a range that ends at the current revision as a subset restore", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* run();
        const result = yield* reject(booted, "subset", {
          revision: 3,
          throughRevision: 4,
          expectedRevision: 4,
          blockIds: ["d"],
        });
        assert.equal(result.status, "saved");
        if (result.status === "saved") assert.equal(result.restored, 1);
        assert.equal(textOf(yield* body(booted), "d"), "d");
      }),
    ),
  );

  it.effect("fails on a stale expected revision and replays a receipt without writing", () =>
    fixture(() =>
      Effect.gen(function* () {
        const booted = yield* run();
        const stale = yield* Effect.flip(
          reject(booted, "stale", {
            revision: 1,
            throughRevision: 3,
            expectedRevision: 3,
            blockIds: ["a"],
          }),
        );
        assert.deepEqual(stale, new C.SpaceCursorStaleError({ revision: 4 }));
        const input = {
          revision: 1,
          throughRevision: 3,
          expectedRevision: 4,
          blockIds: ["a"],
        };
        const first = yield* reject(booted, "replay", input);
        const second = yield* reject(booted, "replay", input);
        assert.deepEqual(second, first);
        assert.equal(yield* revision(booted), 5);
      }),
    ),
  );

  it.effect("reports an unavailable range when a revision after the run is gone", () =>
    fixture((dbPath) =>
      Effect.gen(function* () {
        const booted = yield* run();
        yield* exec(
          dbPath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DELETE FROM spaces_revisions WHERE to_revision = 4`;
          }),
        );
        const failure = yield* Effect.flip(
          reject(booted, "gone", {
            revision: 1,
            throughRevision: 3,
            expectedRevision: 4,
            blockIds: ["a"],
          }),
        );
        assert.deepEqual(failure, new C.SpaceValidationError({ reason: "invalid_recovery_state" }));
      }),
    ),
  );
});
