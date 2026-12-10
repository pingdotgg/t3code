import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";

import * as Liveness from "../databases/Liveness.ts";
import * as PageStore from "../PageStore.ts";
import * as SpacesSql from "../SpacesSql.ts";
import { applyBatch } from "./BlockBatch.ts";
import { getPageRow } from "./Helpers.ts";

const STEP = 1n << 96n;
const TOP = (1n << 128n) - 1n;

const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** Adds the blocks after the page's last root block; nested blocks keep their order under their batch parent. */
export const appendBlocks = Effect.fn("SpacesService.appendBlocks")(function* (
  input: C.SpaceBlocksAppendInput,
  requestBytes: number,
  nowMs: number,
) {
  const sql = yield* SpacesSql.SpacesSql;
  const page = yield* getPageRow(input.pageId);
  yield* PageStore.assertActive(page);
  if (page.root_order === null) yield* Liveness.assertPageLive(page.page_id);
  const ids = new Set(input.blocks.map((block) => block.id));
  if (input.blocks.some((block) => block.parentId !== null && !ids.has(block.parentId)))
    return yield* new C.SpaceValidationError({ reason: "invalid_parent" });
  const [last] = yield* sql<{
    readonly rank: string;
  }>`SELECT rank FROM spaces_blocks WHERE page_id = ${page.page_id} AND deleted = 0 AND parent_id IS NULL ORDER BY rank DESC, block_id DESC LIMIT 1`;
  const base = last ? BigInt(`0x${last.rank}`) : 0n;
  const rootCount = BigInt(input.blocks.filter((block) => block.parentId === null).length);
  const step = rootCount === 0n ? 0n : min(STEP, (TOP - base) / (rootCount + 1n));
  if (rootCount > 0n && step === 0n)
    return yield* new C.SpaceValidationError({ reason: "invalid_order" });
  let roots = 0n;
  const mutations: C.SpaceBlockMutation[] = [];
  for (const block of input.blocks) {
    if (block.parentId !== null) {
      mutations.push({ kind: "insert", block });
      continue;
    }
    const rank = base + ++roots * step;
    mutations.push({
      kind: "insert",
      block: { ...block, order: rank.toString(16).padStart(32, "0") },
    });
  }
  return yield* applyBatch({ page, mutations, mutationId: input.mutationId, nowMs, requestBytes });
});
