// Turns merge page operations into block mutations. Blocks the Doc does not hold travel with
// their parent, and are lifted out of one that is deleted or can no longer hold them.
import * as C from "@t2code/contracts/spaces";
import type * as Schema from "effect/Schema";

import { limits } from "../CorePolicy.ts";
import type { DriveElement, DrivePageElement, DrivePageOp } from "./types.ts";

export type BlockBody = { readonly type: string; readonly content: Schema.Json };

const RANK_END = 1n << 128n;
const RANK_STEP = 1n << 64n;
const BATCH_MUTATIONS = 40;
const BATCH_CHARS = 60_000;

const rankHex = (value: bigint) => value.toString(16).padStart(32, "0");

const isListKind = (type: string) =>
  type === "bulleted_item" || type === "numbered_item" || type === "todo_item";

const listDepth = (element: DriveElement) => ("depth" in element ? element.depth : 0);

interface Node {
  block: C.SpaceBlock;
  parent: C.SpaceBlockId | null;
  /** Needs a new order key. */
  dirty: boolean;
}

/**
 * The mutations that apply `ops` to `blocks`. `synced` is the page's projection before the ops,
 * which gives the list depth of the blocks they leave alone.
 */
export function pageMutations(input: {
  readonly blocks: ReadonlyArray<C.SpaceBlock>;
  readonly synced: ReadonlyArray<DrivePageElement>;
  readonly ops: ReadonlyArray<DrivePageOp>;
  readonly body: (
    blockId: C.SpaceBlockId,
    element: DriveElement,
    previous: C.SpaceBlock | undefined,
  ) => BlockBody | null;
}): ReadonlyArray<C.SpaceBlockMutation> {
  const nodes = new Map<C.SpaceBlockId, Node>();
  const children = new Map<C.SpaceBlockId | null, Array<C.SpaceBlockId>>();
  const childrenOf = (parent: C.SpaceBlockId | null) => {
    let list = children.get(parent);
    if (!list) children.set(parent, (list = []));
    return list;
  };
  const byOrder = [...input.blocks].sort((a, b) =>
    a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : 1,
  );
  for (const block of byOrder) {
    nodes.set(block.id, { block, parent: block.parentId, dirty: false });
    childrenOf(block.parentId).push(block.id);
  }
  const depths = new Map(input.synced.map((item) => [item.blockId, listDepth(item.element)]));

  const detach = (id: C.SpaceBlockId) => {
    const siblings = childrenOf(nodes.get(id)!.parent);
    siblings.splice(siblings.indexOf(id), 1);
  };
  const attach = (id: C.SpaceBlockId, parent: C.SpaceBlockId | null, index: number) => {
    const node = nodes.get(id)!;
    node.parent = parent;
    node.dirty = true;
    childrenOf(parent).splice(index, 0, id);
  };
  /** Moves the matching children out, to just after `id`. */
  const lift = (id: C.SpaceBlockId, matches: (child: C.SpaceBlockId) => boolean) => {
    const node = nodes.get(id)!;
    let after = id;
    for (const child of childrenOf(id).slice()) {
      if (!matches(child)) continue;
      detach(child);
      attach(child, node.parent, childrenOf(node.parent).indexOf(after) + 1);
      after = child;
    }
  };

  const moved = new Set(input.ops.flatMap((op) => (op.kind === "insert" ? [op.blockId] : [])));
  const deleted = input.ops.flatMap((op) =>
    op.kind === "delete" && !moved.has(op.blockId) && nodes.has(op.blockId) ? [op.blockId] : [],
  );
  for (const id of deleted) {
    lift(id, () => true);
    detach(id);
    nodes.delete(id);
  }

  const apply = (node: Node, element: DriveElement) => {
    const body = input.body(node.block.id, element, node.block);
    if (!body) return;
    node.block = { ...node.block, type: body.type, content: body.content } as C.SpaceBlock;
    depths.set(node.block.id, listDepth(element));
  };

  for (const op of input.ops) {
    if (op.kind !== "update") continue;
    const node = nodes.get(op.blockId);
    if (!node) continue;
    apply(node, op.element);
    if (!C.spaceHoldsChildren(node.block.type)) lift(op.blockId, () => true);
  }

  // The Doc is a flat list with a depth per item, so moves and depths are applied to the reading
  // order and the tree is rebuilt from it: a depth change alone never reorders anything.
  let order: Array<C.SpaceBlockId> = [];
  /** The parent a page-only subtree is under. */
  const home = new Map<C.SpaceBlockId, C.SpaceBlockId | null>();
  const flatten = (parent: C.SpaceBlockId | null) => {
    for (const id of children.get(parent) ?? []) {
      order.push(id);
      if (depths.has(id)) flatten(id);
      else home.set(id, parent);
    }
  };
  flatten(null);

  for (const op of input.ops) {
    if (op.kind !== "insert") continue;
    const existing = nodes.get(op.blockId);
    let carried = [op.blockId];
    if (existing) {
      apply(existing, op.element);
      existing.dirty = true;
      // Page-only blocks under a list item travel with it; synced ones have their own ops.
      carried = order.filter((id) => id === op.blockId || home.get(id) === op.blockId);
      order = order.filter((id) => !carried.includes(id));
    } else {
      const body = input.body(op.blockId, op.element, undefined);
      if (!body) continue;
      nodes.set(op.blockId, {
        block: {
          id: op.blockId,
          parentId: null,
          order: rankHex(0n),
          version: 1,
          type: body.type,
          content: body.content,
        } as C.SpaceBlock,
        parent: null,
        dirty: true,
      });
    }
    const depth = listDepth(op.element);
    depths.set(op.blockId, depth);
    const anchor = op.afterBlockId === null ? -1 : order.indexOf(op.afterBlockId);
    let at = op.afterBlockId !== null && anchor < 0 ? order.length : anchor + 1;
    // Past the page-only blocks of items the new one does not go inside.
    while (at < order.length) {
      const owner = home.get(order[at]!);
      if (owner === undefined || owner === null || (depths.get(owner) ?? 0) < depth) break;
      at++;
    }
    order.splice(at, 0, ...carried);
  }

  /** The depth of the next block the Doc holds after each position. */
  const following: Array<number> = [];
  for (let index = order.length - 1, below = 0; index >= 0; index--) {
    following[index] = below;
    below = depths.get(order[index]!) ?? below;
  }
  for (const id of order) if (depths.has(id)) children.delete(id);
  children.delete(null);
  /** The list items the next block can go under, outermost first. */
  const open: Array<C.SpaceBlockId> = [];
  order.forEach((id, index) => {
    const node = nodes.get(id)!;
    // A page-only block stays under its parent, unless the next item has to nest past it.
    const wanted =
      depths.get(id) ??
      Math.max(following[index]!, open.indexOf(home.get(id) as C.SpaceBlockId) + 1);
    const level = Math.min(wanted, open.length);
    const parent = level === 0 ? null : open[level - 1]!;
    if (node.parent !== parent) {
      node.parent = parent;
      node.dirty = true;
    }
    childrenOf(parent).push(id);
    open.length = level;
    if (depths.has(id) && isListKind(node.block.type)) open.push(id);
  });

  const preorder = () => {
    const out: Array<C.SpaceBlockId> = [];
    const visit = (parent: C.SpaceBlockId | null) => {
      for (const id of children.get(parent) ?? []) {
        out.push(id);
        visit(id);
      }
    };
    visit(null);
    return out;
  };

  for (const siblings of children.values()) {
    let low = 0n;
    let renumber = false;
    const ranks = siblings.map((id, index) => {
      const node = nodes.get(id)!;
      const rank = BigInt(`0x${node.block.order}`);
      if (!node.dirty && rank > low) return (low = rank);
      let high = RANK_END;
      for (let next = index + 1; next < siblings.length; next++) {
        const later = nodes.get(siblings[next]!)!;
        if (later.dirty) continue;
        const candidate = BigInt(`0x${later.block.order}`);
        if (candidate > low) {
          high = candidate;
          break;
        }
      }
      const half = (high - low) / 2n;
      if (half < 1n) renumber = true;
      return (low += half < RANK_STEP ? half : RANK_STEP);
    });
    const step = RANK_END / BigInt(siblings.length + 1);
    siblings.forEach((id, index) => {
      const node = nodes.get(id)!;
      const order = rankHex(renumber ? step * BigInt(index + 1) : ranks[index]!);
      node.block = { ...node.block, parentId: node.parent, order };
    });
  }

  const original = new Map(input.blocks.map((block) => [block.id, block]));
  const upserts = preorder().flatMap((id): Array<C.SpaceBlockMutation> => {
    const { block } = nodes.get(id)!;
    const before = original.get(id);
    if (!before) return [{ kind: "insert", block }];
    return before.parentId === block.parentId &&
      before.order === block.order &&
      before.type === block.type &&
      JSON.stringify(before.content) === JSON.stringify(block.content)
      ? []
      : [{ kind: "replace", block }];
  });
  // Deepest first, so no batch boundary leaves a child under a deleted parent.
  const depthOf = (id: C.SpaceBlockId) => {
    let depth = 0;
    for (let at = original.get(id)?.parentId; at; at = original.get(at)?.parentId) depth++;
    return depth;
  };
  const removals = deleted
    .sort((a, b) => depthOf(b) - depthOf(a))
    .map((blockId) => ({ kind: "delete" as const, blockId }));
  return [...upserts, ...removals];
}

/**
 * Splits mutations so each batch stays inside the per-batch node and byte limits. A batch touches
 * each block it changes with everything above and below it, before and after the change.
 */
export function mutationBatches(
  mutations: ReadonlyArray<C.SpaceBlockMutation>,
  blocks: ReadonlyArray<C.SpaceBlock> = [],
): ReadonlyArray<ReadonlyArray<C.SpaceBlockMutation>> {
  const parents = new Map<C.SpaceBlockId, Set<C.SpaceBlockId>>();
  const children = new Map<C.SpaceBlockId, Set<C.SpaceBlockId>>();
  const link = <K, V>(map: Map<K, Set<V>>, key: K, value: V) => {
    const set = map.get(key);
    if (set) set.add(value);
    else map.set(key, new Set([value]));
  };
  for (const block of [
    ...blocks,
    ...mutations.flatMap((mutation) => (mutation.kind === "delete" ? [] : [mutation.block])),
  ]) {
    if (block.parentId === null) continue;
    link(parents, block.id, block.parentId);
    link(children, block.parentId, block.id);
  }
  const reach = (id: C.SpaceBlockId) => {
    const found = new Set([id]);
    for (const map of [parents, children]) {
      const queue = [id];
      for (const at of queue)
        for (const next of map.get(at) ?? []) {
          if (found.has(next)) continue;
          found.add(next);
          queue.push(next);
        }
    }
    return found;
  };

  const batches: Array<Array<C.SpaceBlockMutation>> = [];
  let chars = 0;
  let touched = new Set<C.SpaceBlockId>();
  for (const mutation of mutations) {
    const size = JSON.stringify(mutation).length;
    const nodes = reach(mutation.kind === "delete" ? mutation.blockId : mutation.block.id);
    const batch = batches.at(-1);
    const together = new Set([...touched, ...nodes]);
    if (
      !batch ||
      batch.length >= BATCH_MUTATIONS ||
      chars + size > BATCH_CHARS ||
      together.size > limits.maxMutationNodes
    ) {
      batches.push([mutation]);
      chars = size;
      touched = nodes;
    } else {
      batch.push(mutation);
      chars += size;
      touched = together;
    }
  }
  return batches;
}
