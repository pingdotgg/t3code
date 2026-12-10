// oxlint-disable effecttsgo/node-builtin-import -- fresh ids come from the platform cryptographic generator.
import * as NodeCrypto from "node:crypto";
import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import type * as SqlError from "effect/sql/SqlError";

import * as BlockStore from "../BlockStore.ts";
import { strictSyncedBlock, strictSyncedRefBlock } from "../BlockKinds.ts";
import { ensureDuplicateLimit, limits } from "../CorePolicy.ts";
import * as Liveness from "../databases/Liveness.ts";
import { isoNow } from "../databases/Types.ts";
import * as PageChanges from "../PageChanges.ts";
import * as PageStore from "../PageStore.ts";
import * as PageStructure from "../PageStructure.ts";
import * as Receipts from "../Receipts.ts";
import * as RevisionStore from "../RevisionStore.ts";
import * as SearchStore from "../SearchStore.ts";
import * as SpacesSql from "../SpacesSql.ts";
import { applyBatch } from "./BlockBatch.ts";
import { getPageRow, getSpace, pageSummary } from "./Helpers.ts";

const invalidInput = () => new C.SpaceValidationError({ reason: "invalid_input" });
const isChildPage = (row: BlockStore.BlockRow) =>
  BlockStore.storedBlockFromRow(row).type === "child_page";

/** Inserts an empty page at the end of the space's root list and records its first revision. */
export const insertRootPage = Effect.fn("SpacesService.insertRootPage")(function* (input: {
  readonly spaceId: C.SpaceId;
  readonly title: string;
  readonly mutationId: string;
  readonly nowMs: number;
}) {
  const sql = yield* SpacesSql.SpacesSql;
  const now = isoNow(input.nowMs);
  const [last] = yield* sql<{
    readonly root_order: string;
  }>`SELECT root_order FROM spaces_pages WHERE space_id = ${input.spaceId} AND root_order IS NOT NULL ORDER BY root_order DESC, page_id DESC LIMIT 1`;
  const rank = last ? BigInt(`0x${last.root_order}`) + 1n : 1n;
  if (rank >= 1n << 128n) return yield* new C.SpaceValidationError({ reason: "invalid_order" });
  const id = C.SpacePageId.make(NodeCrypto.randomUUID());
  yield* sql`INSERT INTO spaces_ids (id, kind) VALUES (${id}, 'page')`;
  yield* sql`INSERT INTO spaces_pages (page_id, space_id, title, root_order, created_at, updated_at)
    VALUES (${id}, ${input.spaceId}, ${input.title}, ${rank.toString(16).padStart(32, "0")}, ${now}, ${now})`;
  yield* SearchStore.writeTitle(id, input.title);
  yield* RevisionStore.capture(
    { pageId: id, toRevision: 0, mutationId: input.mutationId, pageBefore: null, blocksBefore: [] },
    input.nowMs,
  );
  yield* sql`UPDATE spaces SET root_order_revision = root_order_revision + 1, updated_at = ${now} WHERE space_id = ${input.spaceId}`;
  yield* PageChanges.recordPage(id, input.spaceId, { tree: true });
  return id;
});

/** Applies the blocks to a page in one revision; every block takes the same validation as a block batch. */
export const insertBlocks = Effect.fn("SpacesService.insertBlocks")(function* (
  pageId: C.SpacePageId,
  blocks: readonly C.SpaceBlock[],
  mutationId: string,
  nowMs: number,
) {
  if (blocks.length === 0) return;
  yield* applyBatch({
    page: yield* getPageRow(pageId),
    mutations: blocks.map((block) => ({ kind: "insert" as const, block })),
    mutationId,
    nowMs,
    requestBytes: 0,
  });
});

interface Copy {
  readonly environmentId: C.SpacePageDuplicateInput["environmentId"];
  readonly mutationId: string;
  readonly nowMs: number;
  readonly includeSubpages: boolean;
  readonly spaceId: C.SpaceId;
  pages: number;
  blocks: number;
  skipped: number;
}

const liveChildPages = Effect.fnUntraced(function* (pageId: string) {
  const sql = yield* SpacesSql.SpacesSql;
  return yield* sql<{ readonly owner_block_id: string; readonly child_page_id: C.SpacePageId }>`
    SELECT o.owner_block_id, o.child_page_id FROM spaces_page_owners o
    JOIN spaces_blocks b ON b.block_id = o.owner_block_id
    JOIN spaces_pages p ON p.page_id = o.child_page_id
    WHERE b.page_id = ${pageId} AND b.deleted = 0 AND p.trash_batch_id IS NULL`;
});

/** Counts the pages and blocks a copy would write, so an oversized tree is refused before any write. */
const survey = Effect.fnUntraced(function* (rootId: C.SpacePageId, includeSubpages: boolean) {
  const sql = yield* SpacesSql.SpacesSql;
  const pages: string[] = [rootId];
  let blocks = 0;
  for (let i = 0; i < pages.length; i++) {
    const [count] = yield* sql<{
      readonly n: number;
    }>`SELECT COUNT(*) AS n FROM spaces_blocks WHERE page_id = ${pages[i]!} AND deleted = 0 AND json_extract(payload, '$.type') <> 'child_page'`;
    blocks += count?.n ?? 0;
    yield* ensureDuplicateLimit("maxDuplicateBlocks", blocks);
    if (!includeSubpages) continue;
    for (const child of yield* liveChildPages(pages[i]!)) pages.push(child.child_page_id);
    yield* ensureDuplicateLimit("maxDuplicatePages", pages.length);
  }
});

const createChild = Effect.fnUntraced(function* (
  copy: Copy,
  placement: C.SpaceCreateChildPageInput["placement"],
  title: string,
) {
  const plan = yield* PageStructure.plan(
    {
      environmentId: copy.environmentId,
      target: { kind: "blocks", pageId: placement.pageId, blockIds: [] },
      destination: { kind: "child", placement },
    },
    0,
  );
  const result = yield* PageStructure.apply(plan, copy.mutationId, copy.nowMs, title);
  if (!("page" in result) || !("ownerBlockId" in result) || result.ownerBlockId === null)
    return yield* new C.SpacesUnavailableError({ stage: "storage" });
  return { pageId: result.page.id, ownerBlockId: result.ownerBlockId };
});

const copyIcon = Effect.fnUntraced(function* (source: PageStore.PageRow, target: C.SpacePageId) {
  const sql = yield* SpacesSql.SpacesSql;
  if (source.icon)
    yield* sql`UPDATE spaces_pages SET icon = ${source.icon} WHERE page_id = ${target}`;
});

const copyPage = Effect.fn("SpacesService.copyPage")(function* (
  copy: Copy,
  source: PageStore.PageRow,
  target: C.SpacePageId,
): Effect.fn.Return<void, C.SpaceServiceError | SqlError.SqlError, SpacesSql.SpacesSql> {
  const sql = yield* SpacesSql.SpacesSql;
  yield* copyIcon(source, target);
  copy.pages++;
  const rows =
    yield* sql<BlockStore.BlockRow>`SELECT * FROM spaces_blocks WHERE page_id = ${source.page_id} AND deleted = 0 ORDER BY rank, block_id`;
  const byParent = new Map<string | null, BlockStore.BlockRow[]>();
  for (const row of rows) {
    const group = byParent.get(row.parent_id);
    if (group) group.push(row);
    else byParent.set(row.parent_id, [row]);
  }
  const liveSources = new Set<string>();
  for (const row of rows) {
    const ref = strictSyncedRefBlock(BlockStore.storedBlockFromRow(row));
    if (!ref || liveSources.has(ref.content.sourceBlockId)) continue;
    const [source] = yield* sql<BlockStore.BlockRow>`SELECT * FROM spaces_blocks
      WHERE block_id = ${ref.content.sourceBlockId} AND deleted = 0`;
    if (source && strictSyncedBlock(BlockStore.storedBlockFromRow(source)))
      liveSources.add(ref.content.sourceBlockId);
  }
  const countBelow = (row: BlockStore.BlockRow): number =>
    (isChildPage(row) ? 0 : 1) +
    (byParent.get(row.block_id) ?? []).reduce((sum, child) => sum + countBelow(child), 0);
  const ids = new Map<string, string>();
  const parentOf = new Map<string, string | null>();
  const inserts: C.SpaceBlock[] = [];
  const add = (block: C.SpaceBlock, newParent: string | null) => {
    const id = NodeCrypto.randomUUID();
    ids.set(block.id, id);
    parentOf.set(id, newParent);
    return id;
  };
  const visit = (parent: string | null, newParent: string | null) => {
    for (const row of byParent.get(parent) ?? []) {
      const block = BlockStore.storedBlockFromRow(row);
      if (block.type === "child_page") continue;
      const ref = strictSyncedRefBlock(block);
      if (
        !BlockStore.editable(block) ||
        (block.type === "database" && source.space_id !== copy.spaceId) ||
        (ref && !liveSources.has(ref.content.sourceBlockId))
      ) {
        copy.skipped += countBelow(row);
        continue;
      }
      const id = add(block, newParent);
      if (block.type === "synced_block") {
        inserts.push({
          id: C.SpaceBlockId.make(id),
          parentId: newParent === null ? null : C.SpaceBlockId.make(newParent),
          order: block.order,
          version: 1,
          type: "synced_ref",
          content: { sourceBlockId: block.id },
        });
        continue;
      }
      inserts.push({
        ...block,
        id: C.SpaceBlockId.make(id),
        parentId: newParent === null ? null : C.SpaceBlockId.make(newParent),
      });
      visit(row.block_id, id);
    }
  };
  visit(null, null);
  // A batch touches its blocks and every ancestor, so chunks close before that set passes the node limit.
  let chunk: C.SpaceBlock[] = [];
  let touched = new Set<string>();
  for (const block of inserts) {
    const chain: string[] = [block.id];
    for (let at: string | null = block.parentId; at !== null; at = parentOf.get(at) ?? null)
      chain.push(at);
    if (
      chunk.length > 0 &&
      touched.size + chain.filter((id) => !touched.has(id)).length > limits.maxMutationNodes
    ) {
      yield* insertBlocks(target, chunk, copy.mutationId, copy.nowMs);
      chunk = [];
      touched = new Set();
    }
    chunk.push(block);
    for (const id of chain) touched.add(id);
  }
  yield* insertBlocks(target, chunk, copy.mutationId, copy.nowMs);
  copy.blocks += inserts.length;
  if (!copy.includeSubpages) return;
  const children = new Map(
    (yield* liveChildPages(source.page_id)).map((c) => [c.owner_block_id, c.child_page_id]),
  );
  // Later siblings go first so each new sub-page's before-anchor already exists in the copy.
  for (const [parent, siblings] of byParent) {
    const newParent = parent === null ? null : (ids.get(parent) ?? undefined);
    if (newParent === undefined) continue;
    let anchor: string | null = null;
    for (const row of [...siblings].reverse()) {
      const child = children.get(row.block_id);
      if (!isChildPage(row) || child === undefined) {
        anchor = ids.get(row.block_id) ?? anchor;
        continue;
      }
      const childSource = yield* getPageRow(child);
      const created = yield* createChild(
        copy,
        {
          pageId: target,
          parentId: newParent === null ? null : C.SpaceBlockId.make(newParent),
          beforeBlockId: anchor === null ? null : C.SpaceBlockId.make(anchor),
        },
        childSource.title,
      );
      anchor = created.ownerBlockId;
      yield* copyPage(copy, childSource, created.pageId);
    }
  }
});

/** Copies a page, optionally with its sub-pages, as one new page in the same transaction. */
export const duplicatePage = Effect.fn("SpacesService.duplicatePage")(function* (
  input: C.SpacePageDuplicateInput,
  meta: Receipts.Metadata,
) {
  const sql = yield* SpacesSql.SpacesSql;
  const source = yield* getPageRow(input.pageId);
  yield* PageStore.assertActive(source);
  if (source.data_source_id !== null) return yield* invalidInput();
  if (source.root_order === null && !(yield* Liveness.pageLive(source.page_id)))
    return yield* invalidInput();
  const spaceId = input.destination?.spaceId ?? source.space_id;
  yield* getSpace(spaceId);
  yield* survey(source.page_id, input.includeSubpages);
  const title = input.title ?? source.title;
  const copy: Copy = {
    environmentId: input.environmentId,
    mutationId: input.mutationId,
    nowMs: meta.observed_time_ms,
    includeSubpages: input.includeSubpages,
    spaceId,
    pages: 0,
    blocks: 0,
    skipped: 0,
  };
  let top: C.SpacePageId;
  if (input.destination !== undefined || source.owner_block_id === null) {
    top = yield* insertRootPage({
      spaceId,
      title,
      mutationId: input.mutationId,
      nowMs: meta.observed_time_ms,
    });
    if (input.destination === undefined && source.root_order !== null) {
      const [next] = yield* sql<{
        readonly page_id: C.SpacePageId;
      }>`SELECT page_id FROM spaces_pages WHERE space_id = ${source.space_id} AND root_order IS NOT NULL AND page_id <> ${top}
        AND (root_order, page_id) > (${source.root_order}, ${source.page_id}) ORDER BY root_order, page_id LIMIT 1`;
      if (next) {
        const plan = yield* PageStructure.plan(
          {
            environmentId: input.environmentId,
            target: { kind: "page", pageId: top },
            destination: { kind: "root", spaceId, beforePageId: next.page_id },
          },
          0,
        );
        yield* PageStructure.apply(plan, input.mutationId, meta.observed_time_ms);
      }
    }
  } else {
    const [owner] =
      yield* sql<BlockStore.BlockRow>`SELECT * FROM spaces_blocks WHERE block_id = ${source.owner_block_id}`;
    if (!owner) return yield* new C.SpacesUnavailableError({ stage: "storage" });
    const [next] = yield* sql<{
      readonly block_id: C.SpaceBlockId;
    }>`SELECT block_id FROM spaces_blocks WHERE page_id = ${owner.page_id} AND parent_id IS ${owner.parent_id} AND deleted = 0
      AND (rank, block_id) > (${owner.rank}, ${owner.block_id}) ORDER BY rank, block_id LIMIT 1`;
    top = (yield* createChild(
      copy,
      {
        pageId: C.SpacePageId.make(owner.page_id),
        parentId: owner.parent_id === null ? null : C.SpaceBlockId.make(owner.parent_id),
        beforeBlockId: next?.block_id ?? null,
      },
      title,
    )).pageId;
  }
  yield* copyPage(copy, source, top);
  yield* sql`UPDATE spaces_core SET catalog_revision = catalog_revision + 1 WHERE singleton = 1`;
  return {
    page: pageSummary(yield* getPageRow(top)),
    copied: { pages: copy.pages, blocks: copy.blocks },
    skipped: { blocks: copy.skipped },
  };
});
