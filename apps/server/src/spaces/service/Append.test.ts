import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t2code/contracts/baseSchemas";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";

import { withSpaceActor } from "../Actor.ts";
import { block, boot, env, fixture, recoveryIntent } from "./Spaces.testkit.ts";

const rank = (n: bigint) => n.toString(16).padStart(32, "0");
const STEP = 1n << 96n;

const appendInput = (
  common: { readonly environmentId: C.SpaceBlocksAppendInput["environmentId"] } & {
    readonly receiptEpoch: C.SpaceBlocksAppendInput["receiptEpoch"];
  },
  pageId: C.SpacePageId,
  mutationId: string,
  blocks: readonly C.SpaceBlock[],
): C.SpaceBlocksAppendInput => ({
  ...common,
  mutationId: C.SpaceMutationId.make(mutationId),
  pageId,
  blocks,
});

const read = (
  service: Effect.Success<ReturnType<typeof boot>>["service"],
  pageId: C.SpacePageId,
  revision: number,
) =>
  service
    .readBlocks({ ...env, pageId, revision })
    .pipe(
      Effect.map((window) =>
        window.blocks.map(
          (b) => [String(b.id), b.parentId && String(b.parentId), b.order] as const,
        ),
      ),
    );

it.layer(NodeServices.layer)("Spaces append blocks", (it) => {
  it.effect("appends to an empty page in the order given", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const saved = yield* service.appendBlocks(
          appendInput(common, page.id, "append", [block("a", 9), block("b", 3)]),
        );
        assert.equal(saved.status, "saved");
        assert.equal(saved.revision, 1);
        assert.deepEqual(yield* read(service, page.id, 1), [
          ["a", null, rank(STEP)],
          ["b", null, rank(2n * STEP)],
        ]);
      }),
    ),
  );

  it.effect("places roots after the last root and leaves existing blocks untouched", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page, request } = yield* boot();
        yield* service.applyBlockBatch(
          request("seed", 0, [
            { kind: "insert", block: block("first", 1) },
            { kind: "insert", block: block("last", 5) },
          ]),
        );
        const saved = yield* service.appendBlocks(
          appendInput(common, page.id, "append", [block("x", 1), block("y", 1)]),
        );
        assert.equal(saved.revision, 2);
        assert.deepEqual(yield* read(service, page.id, 2), [
          ["first", null, rank(1n)],
          ["last", null, rank(5n)],
          ["x", null, rank(5n + STEP)],
          ["y", null, rank(5n + 2n * STEP)],
        ]);
      }),
    ),
  );

  it.effect("fits a full chunk after a last root the editor pushed near the top", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page, request } = yield* boot();
        const top = (1n << 128n) - (1n << 95n);
        yield* service.applyBlockBatch(
          request("seed", 0, [
            { kind: "insert", block: { ...block("last", 1), order: rank(top) } },
          ]),
        );
        const blocks = Array.from({ length: 100 }, (_, i) => block(`n${i}`, 1));
        const saved = yield* service.appendBlocks(appendInput(common, page.id, "append", blocks));
        assert.equal(saved.revision, 2);
        const first = yield* service.readBlocks({ ...env, pageId: page.id, revision: 2 });
        assert.isNotNull(first.nextCursor);
        const rest = yield* service.readBlocks({
          ...env,
          pageId: page.id,
          revision: 2,
          cursor: first.nextCursor ?? undefined,
        });
        const orders = [...first.blocks, ...rest.blocks].map((b) => BigInt(`0x${b.order}`));
        assert.deepEqual(
          [...first.blocks, ...rest.blocks].map((b) => b.id),
          [C.SpaceBlockId.make("last"), ...blocks.map((b) => b.id)],
        );
        assert.isTrue(
          orders.every((order, i) => order < 1n << 128n && (i === 0 || order > orders[i - 1]!)),
        );
      }),
    ),
  );

  it.effect("keeps nested blocks under their batch parent in their own order", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const toggle: C.SpaceBlock = { ...block("parent", 1), type: "toggle" };
        const parent = C.SpaceBlockId.make("parent");
        yield* service.appendBlocks(
          appendInput(common, page.id, "append", [
            toggle,
            block("kid-b", 8, parent),
            block("kid-a", 2, parent),
          ]),
        );
        assert.deepEqual(yield* read(service, page.id, 1), [
          ["parent", null, rank(STEP)],
          ["kid-a", "parent", rank(2n)],
          ["kid-b", "parent", rank(8n)],
        ]);
      }),
    ),
  );

  it.effect("refuses a parent outside the batch and writes nothing", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page, request } = yield* boot();
        yield* service.applyBlockBatch(
          request("seed", 0, [{ kind: "insert", block: { ...block("host", 1), type: "toggle" } }]),
        );
        const error = yield* Effect.flip(
          service.appendBlocks(
            appendInput(common, page.id, "append", [block("kid", 1, C.SpaceBlockId.make("host"))]),
          ),
        );
        assert.deepEqual(error, new C.SpaceValidationError({ reason: "invalid_parent" }));
        assert.equal((yield* service.getPage({ ...env, pageId: page.id })).page.revision, 1);
      }),
    ),
  );

  it.effect("refuses a trashed page", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        yield* service.trashPage(yield* recoveryIntent(service, common, page.id, "trash", "trash"));
        const error = yield* Effect.flip(
          service.appendBlocks(appendInput(common, page.id, "append", [block("a")])),
        );
        assert.deepEqual(error, new C.SpaceValidationError({ reason: "trashed" }));
      }),
    ),
  );

  it.effect("refuses 101 blocks at the schema", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const blocks = Array.from({ length: 101 }, (_, i) => block(`b${i}`, i + 1));
        const error = yield* Effect.flip(
          service.appendBlocks(appendInput(common, page.id, "append", blocks)),
        );
        assert.deepEqual(error, new C.SpaceValidationError({ reason: "invalid_input" }));
        const hundred = yield* service.appendBlocks(
          appendInput(common, page.id, "append-100", blocks.slice(0, 100)),
        );
        assert.equal(hundred.revision, 1);
      }),
    ),
  );

  it.effect("refuses a duplicate id inside the batch and an id already in use", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const twice = yield* Effect.flip(
          service.appendBlocks(
            appendInput(common, page.id, "twice", [block("a", 1), block("a", 2)]),
          ),
        );
        assert.deepEqual(twice, new C.SpaceValidationError({ reason: "duplicate_id" }));
        yield* service.appendBlocks(appendInput(common, page.id, "once", [block("a", 1)]));
        const reused = yield* Effect.flip(
          service.appendBlocks(appendInput(common, page.id, "reused", [block("a", 1)])),
        );
        assert.deepEqual(reused, new C.SpaceValidationError({ reason: "duplicate_id" }));
      }),
    ),
  );

  it.effect("records the current actor on the revision", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        yield* service.appendBlocks(appendInput(common, page.id, "user", [block("a", 1)]));
        const agent: C.SpaceActor = { kind: "agent", threadId: ThreadId.make("thread-1") };
        yield* service
          .appendBlocks(appendInput(common, page.id, "agent", [block("b", 1)]))
          .pipe(withSpaceActor(agent));
        const listed = yield* service.listPageRevisions({ ...env, pageId: page.id });
        assert.deepEqual(
          listed.entries.map((entry) => [entry.revision, entry.actor, entry.blockIds]),
          [
            [2, agent, [C.SpaceBlockId.make("b")]],
            [1, { kind: "user" }, [C.SpaceBlockId.make("a")]],
            [0, { kind: "user" }, []],
          ],
        );
      }),
    ),
  );

  it.effect("replays the stored receipt for the same mutation id", () =>
    fixture(() =>
      Effect.gen(function* () {
        const { service, common, page } = yield* boot();
        const input = appendInput(common, page.id, "append", [block("a", 1)]);
        const first = yield* service.appendBlocks(input);
        const second = yield* service.appendBlocks(input);
        assert.deepEqual(second, first);
        assert.equal((yield* service.getPage({ ...env, pageId: page.id })).page.revision, 1);
        const changed = yield* Effect.flip(
          service.appendBlocks({ ...input, blocks: [block("b", 1)] }),
        );
        assert.equal(changed._tag, "SpaceMutationIdMismatchError");
      }),
    ),
  );
});
