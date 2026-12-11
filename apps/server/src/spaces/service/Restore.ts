// oxlint-disable effecttsgo/node-builtin-import -- fresh ids come from the platform cryptographic generator.
import * as NodeCrypto from "node:crypto";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as AssetReferences from "../assets/References.ts";
import { strictSyncedBlock, strictSyncedRefBlock } from "../BlockKinds.ts";
import * as BlockStore from "../BlockStore.ts";
import { limits } from "../CorePolicy.ts";
import * as Liveness from "../databases/Liveness.ts";
import * as PageStore from "../PageStore.ts";
import * as SpacesSql from "../SpacesSql.ts";
import { applyBatch } from "./BlockBatch.ts";
import { getPageRow } from "./Helpers.ts";
import { pageStatesBetween } from "./RevisionDiff.ts";

const ID_CHUNK = 200;
const media = new Set(["image", "pdf", "video"]);
const decodeKnown = Schema.decodeUnknownOption(C.SpaceKnownBlock);

type Item =
  | { readonly kind: "replace"; readonly block: C.SpaceBlock }
  | { readonly kind: "insert"; readonly block: C.SpaceBlock }
  | { readonly kind: "delete" };

const inChunks = <A, E, R>(
  ids: readonly string[],
  run: (chunk: readonly string[]) => Effect.Effect<readonly A[], E, R>,
) =>
  Effect.forEach(
    Array.from({ length: Math.ceil(ids.length / ID_CHUNK) }, (_, i) =>
      ids.slice(i * ID_CHUNK, (i + 1) * ID_CHUNK),
    ),
    run,
  ).pipe(Effect.map((groups) => groups.flat()));

const writable = (block: C.SpaceBlock) =>
  block.type !== "child_page" && block.type !== "database" && BlockStore.editable(block);

/** Whether a block may be written back: media must still have a ready asset and a ref needs a live source. */
const restorable = Effect.fnUntraced(function* (block: C.SpaceBlock) {
  if (!writable(block)) return false;
  if (media.has(block.type)) {
    const known = decodeKnown(block);
    if (Option.isNone(known)) return false;
    const ready = yield* AssetReferences.validate(known.value).pipe(
      Effect.as(true),
      Effect.catchTags({ SpaceAssetError: () => Effect.succeed(false) }),
    );
    if (!ready) return false;
  }
  const ref = strictSyncedRefBlock(block);
  if (ref) {
    const sql = yield* SpacesSql.SpacesSql;
    const [source] = yield* sql<BlockStore.BlockRow>`SELECT * FROM spaces_blocks
      WHERE block_id = ${ref.content.sourceBlockId} AND deleted = 0`;
    if (!source || !strictSyncedBlock(BlockStore.storedBlockFromRow(source))) return false;
  }
  return true;
});

const plan = Effect.fnUntraced(function* (
  pageId: string,
  changes: readonly C.SpaceRevisionBlockChange[],
) {
  const sql = yield* SpacesSql.SpacesSql;
  const items = new Map<string, Item>();
  const changeOf = new Map<string, C.SpaceRevisionBlockChange>(
    changes.map((change) => [change.blockId, change]),
  );
  let skipped = 0;
  for (const { blockId, change, before, after } of changes) {
    if (change === "moved") {
      skipped++;
      continue;
    }
    if ((after !== null && !writable(after)) || (before !== null && !(yield* restorable(before)))) {
      skipped++;
      continue;
    }
    if (change === "added") items.set(blockId, { kind: "delete" });
    else if (change === "changed") items.set(blockId, { kind: "replace", block: before! });
    else items.set(blockId, { kind: "insert", block: before! });
  }
  const newIds = new Map<string, string>();
  for (const [id, item] of items)
    if (item.kind === "insert") newIds.set(id, NodeCrypto.randomUUID());
  const outside = [
    ...new Set(
      [...items.values()].flatMap((item) =>
        item.kind !== "delete" && item.block.parentId !== null && !changeOf.has(item.block.parentId)
          ? [item.block.parentId]
          : [],
      ),
    ),
  ];
  const liveOutside = new Set(
    (yield* inChunks(
      outside,
      (chunk) =>
        sql<{ readonly block_id: string }>`SELECT block_id FROM spaces_blocks
        WHERE page_id = ${pageId} AND deleted = 0 AND block_id IN ${sql.in(chunk)}`,
    )).map((row) => row.block_id),
  );
  const deletes = [...items].filter(([, item]) => item.kind === "delete").map(([id]) => id);
  const children = yield* inChunks(
    deletes,
    (chunk) =>
      sql<{
        readonly block_id: string;
        readonly parent_id: string;
      }>`SELECT block_id, parent_id FROM spaces_blocks
      WHERE page_id = ${pageId} AND deleted = 0 AND parent_id IN ${sql.in(chunk)}
      LIMIT ${limits.maxMutationNodes + 1}`,
  );
  const live = (id: string) => {
    const item = items.get(id);
    if (item) return item.kind !== "delete";
    const change = changeOf.get(id);
    return change ? change.change !== "removed" && change.after !== null : liveOutside.has(id);
  };
  // A skipped block drags its dependents along: children of a block that cannot come back, and parents of a block that cannot leave.
  for (let again = true; again;) {
    again = false;
    for (const [id, item] of items) {
      if (item.kind === "delete") {
        const stranded = children.some((child) => {
          const kind = items.get(child.block_id)?.kind;
          return child.parent_id === id && kind !== "delete" && kind !== "replace";
        });
        if (!stranded) continue;
      } else if (item.block.parentId === null || live(item.block.parentId)) continue;
      items.delete(id);
      skipped++;
      again = true;
    }
  }
  const depth = (id: string): number => {
    const item = items.get(id);
    const parent = item && item.kind !== "delete" ? item.block.parentId : null;
    return parent !== null && newIds.has(parent) ? 1 + depth(parent) : 0;
  };
  const remap = (block: C.SpaceBlock, id: string): C.SpaceBlock => ({
    ...block,
    id: C.SpaceBlockId.make(id),
    parentId:
      block.parentId === null
        ? null
        : C.SpaceBlockId.make(newIds.get(block.parentId) ?? block.parentId),
  });
  const mutations: C.SpaceBlockMutation[] = [];
  const inserts = [...items]
    .filter(([, item]) => item.kind === "insert")
    .sort(([a], [b]) => depth(a) - depth(b));
  for (const [id, item] of inserts)
    if (item.kind === "insert")
      mutations.push({ kind: "insert", block: remap(item.block, newIds.get(id)!) });
  for (const [id, item] of items) {
    if (item.kind === "replace") mutations.push({ kind: "replace", block: remap(item.block, id) });
    else if (item.kind === "delete")
      mutations.push({ kind: "delete", blockId: C.SpaceBlockId.make(id) });
  }
  return { mutations, skipped };
});

/** Writes the page body back to an earlier revision as a new revision; title, icon, location and trash state stay. */
export const restorePageRevision = Effect.fn("SpacesService.restorePageRevision")(function* (
  input: C.SpacePageRestoreRevisionInput,
  requestBytes: number,
  nowMs: number,
) {
  const page = yield* getPageRow(input.pageId);
  yield* PageStore.assertActive(page);
  if (page.root_order === null) yield* Liveness.assertPageLive(page.page_id);
  if (page.revision !== input.expectedRevision)
    return yield* new C.SpaceCursorStaleError({ revision: page.revision });
  const through = input.throughRevision ?? page.revision;
  const states = yield* pageStatesBetween({
    pageId: page.page_id,
    from: input.revision,
    to: through,
    nowMs,
    ...(input.blockIds ? { only: new Set<string>(input.blockIds) } : {}),
  });
  if (states.status === "unavailable")
    return yield* new C.SpaceValidationError({ reason: "invalid_recovery_state" });
  let changes = states.changes;
  // A block changed again after `through` is later work, so it is skipped rather than overwritten.
  if (through < page.revision && changes.length > 0) {
    const later = yield* pageStatesBetween({
      pageId: page.page_id,
      from: through,
      to: page.revision,
      nowMs,
      only: new Set<string>(changes.map((change) => change.blockId)),
    });
    if (later.status === "unavailable")
      return yield* new C.SpaceValidationError({ reason: "invalid_recovery_state" });
    const changedLater = new Set<string>(later.changes.map((change) => change.blockId));
    changes = changes.filter((change) => !changedLater.has(change.blockId));
  }
  const conflicts = states.changes.length - changes.length;
  const planned = yield* plan(page.page_id, changes);
  if (planned.mutations.length === 0)
    return {
      pageId: page.page_id,
      revision: page.revision,
      restored: 0,
      skipped: planned.skipped + conflicts,
    };
  const applied = yield* applyBatch({
    page,
    mutations: planned.mutations,
    mutationId: input.mutationId,
    nowMs,
    requestBytes,
  });
  return {
    pageId: page.page_id,
    revision: applied.revision,
    restored: planned.mutations.length,
    skipped: planned.skipped + conflicts,
  };
});
