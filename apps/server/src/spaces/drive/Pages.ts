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

  const chainOf = (id: C.SpaceBlockId) => {
    const chain = [id];
    for (let at = nodes.get(id)!.parent; at !== null; at = nodes.get(at)!.parent) chain.push(at);
    return chain;
  };
  /** Puts a detached block right after `anchor` in reading order, at list depth `depth`. */
  const place = (id: C.SpaceBlockId, anchor: C.SpaceBlockId | null, depth: number) => {
    if (anchor === null || !nodes.has(anchor)) {
      attach(id, null, anchor === null ? 0 : childrenOf(null).length);
      return;
    }
    const chain = chainOf(anchor);
    const anchorDepth = chain.length - 1;
    const anchorIsList = isListKind(nodes.get(anchor)!.block.type);
    const target = isListKind(nodes.get(id)!.block.type)
      ? Math.min(depth, anchorIsList ? anchorDepth + 1 : 0)
      : 0;
    if (target === anchorDepth + 1) {
      attach(id, anchor, 0);
      return;
    }
    const sibling = chain[anchorDepth - target]!;
    const parent = nodes.get(sibling)!.parent;
    attach(id, parent, childrenOf(parent).indexOf(sibling) + 1);
  };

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
    const wasList = isListKind(node.block.type);
    apply(node, op.element);
    if (!C.spaceHoldsChildren(node.block.type)) lift(op.blockId, () => true);
    else if (wasList && !isListKind(node.block.type))
      lift(op.blockId, (child) => isListKind(nodes.get(child)!.block.type));
  }

  for (const op of input.ops) {
    if (op.kind !== "insert") continue;
    const existing = nodes.get(op.blockId);
    if (existing) {
      // Synced children stay where they are; the merge moves them itself if the Doc did.
      lift(op.blockId, (child) => depths.has(child));
      detach(op.blockId);
      apply(existing, op.element);
      place(op.blockId, op.afterBlockId, listDepth(op.element));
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
      depths.set(op.blockId, listDepth(op.element));
      place(op.blockId, op.afterBlockId, listDepth(op.element));
    }
  }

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

  // A block the Doc holds at another depth than the tree gives it is moved under the right one.
  let previous: C.SpaceBlockId | null = null;
  /** The last block the Doc holds, and the ones only the page has since it. */
  let held: C.SpaceBlockId | null = null;
  let local: Array<C.SpaceBlockId> = [];
  for (const id of preorder()) {
    const depth = depths.get(id);
    const level = chainOf(id).length - 1;
    if (depth !== undefined && previous !== null && level !== depth) {
      const parent = nodes.get(id)!.parent;
      const index = childrenOf(parent).indexOf(id);
      const dirty = nodes.get(id)!.dirty;
      // A local block cannot be nested under: those in between go down with the item instead.
      const deeper = held !== null && depth > level;
      const between = deeper
        ? local.filter((block) => !local.includes(nodes.get(block)!.parent!))
        : [];
      detach(id);
      place(id, deeper ? held : previous, depth);
      const node = nodes.get(id)!;
      if (node.parent === parent && childrenOf(parent).indexOf(id) === index) node.dirty = dirty;
      for (const block of between) {
        detach(block);
        attach(block, node.parent, childrenOf(node.parent).indexOf(id));
      }
    }
    previous = id;
    if (depth === undefined) local.push(id);
    else {
      held = id;
      local = [];
    }
  }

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
