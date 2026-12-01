import type { BoardCard, BoardCardId } from "@t3tools/contracts";

/** A row of the requirement's plan; one part of the requirement is a sub-requirement. */
type GraphTask = Pick<BoardCard, "id" | "blockedBy"> & {
  readonly partOfCardId?: BoardCardId | null;
};

/** Sizes in pixels. A task card holds a kicker, a title and one line; another card only a title. */
const TASK_NODE = { width: 208, height: 76 } as const;
const EXTERNAL_NODE = { width: 176, height: 52 } as const;
const GAP_X = 24;
const GAP_Y = 40;
const PAD = 16;
/** How far apart arrows meeting one card sit, so each can be told apart and picked out. */
const PORT_SPREAD = 14;

export type GraphNode<T> =
  | {
      readonly kind: "task";
      readonly task: T;
      readonly draft: boolean;
      /** A sub-requirement: worked in a thread of its own, opened rather than picked. */
      readonly sub: boolean;
      /** A task's place among the plan's tasks, counting from 1; 0 for a sub-requirement. */
      readonly number: number;
      readonly layer: number;
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly kind: "external";
      /** The card waited on, outside this requirement. */
      readonly cardId: BoardCardId;
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
    };

export interface GraphEdge {
  readonly from: BoardCardId;
  readonly to: BoardCardId;
  /** One end is a planned task not in effect yet. */
  readonly draft: boolean;
  /** It starts at a card outside this requirement. */
  readonly external: boolean;
  /** SVG path: down from the card waited on, across, down into the one that waits. */
  readonly path: string;
  /** The tip of the arrow, where it meets the card that waits. */
  readonly tip: { readonly x: number; readonly y: number };
}

export interface TaskGraph<T> {
  /** Top to bottom, and left to right in a row, which is also the order to tab through them. */
  readonly nodes: ReadonlyArray<GraphNode<T>>;
  readonly edges: ReadonlyArray<GraphEdge>;
  readonly width: number;
  readonly height: number;
}

/**
 * A requirement's tasks, and sub-requirements, as rows: each one row below the lowest it waits on.
 * Cards outside the requirement it waits on sit in a row above; a gone one (`known`) is left out.
 * The wait closing a loop is dropped.
 */
export function taskGraph<T extends GraphTask>(
  tasks: ReadonlyArray<T>,
  drafts: ReadonlyArray<T>,
  known: (id: BoardCardId) => boolean,
): TaskGraph<T> {
  const all = [...tasks, ...drafts];
  const draftIds = new Set(drafts.map((task) => task.id));
  const byId = new Map(all.map((task) => [task.id, task]));

  // Layers by a walk up each task's blockers; a blocker still on the walk closes a loop.
  const layers = new Map<BoardCardId, number>();
  const kept = new Map<BoardCardId, Array<BoardCardId>>();
  const onWalk = new Set<BoardCardId>();
  const layerOf = (task: T): number => {
    const done = layers.get(task.id);
    if (done !== undefined) return done;
    onWalk.add(task.id);
    const inside: Array<BoardCardId> = [];
    let layer = 0;
    for (const id of task.blockedBy) {
      const blocker = byId.get(id);
      if (blocker === undefined || onWalk.has(id) || inside.includes(id)) continue;
      inside.push(id);
      layer = Math.max(layer, layerOf(blocker) + 1);
    }
    onWalk.delete(task.id);
    kept.set(task.id, inside);
    layers.set(task.id, layer);
    return layer;
  };
  for (const task of all) layerOf(task);

  const externalIds: Array<BoardCardId> = [];
  for (const task of all) {
    for (const id of task.blockedBy) {
      if (!byId.has(id) && known(id) && !externalIds.includes(id)) externalIds.push(id);
    }
  }

  const depth = Math.max(-1, ...layers.values()) + 1;
  const rows: Array<Array<T>> = Array.from({ length: depth }, () => []);
  for (const task of all) rows[layers.get(task.id) ?? 0]?.push(task);

  const slot = TASK_NODE.width + GAP_X;
  const widest = Math.max(1, externalIds.length, ...rows.map((row) => row.length));
  const width = PAD * 2 + widest * slot - GAP_X;
  // Each row is centred, so a lone task under two sits between them.
  const left = (count: number, index: number) => PAD + ((widest - count) * slot) / 2 + index * slot;
  const rowTop = (row: number) => PAD + row * (TASK_NODE.height + GAP_Y);
  const offset = externalIds.length > 0 ? 1 : 0;

  const nodes: Array<GraphNode<T>> = externalIds.map((cardId, index) => ({
    kind: "external",
    cardId,
    x: left(externalIds.length, index) + (TASK_NODE.width - EXTERNAL_NODE.width) / 2,
    y: rowTop(0) + (TASK_NODE.height - EXTERNAL_NODE.height),
    ...EXTERNAL_NODE,
  }));
  const isSub = (task: T) => (task.partOfCardId ?? null) !== null;
  const numbers = new Map(
    all.filter((task) => !isSub(task)).map((task, index) => [task.id, index + 1]),
  );
  rows.forEach((row, layer) => {
    row.forEach((task, index) => {
      nodes.push({
        kind: "task",
        task,
        draft: draftIds.has(task.id),
        sub: isSub(task),
        number: numbers.get(task.id) ?? 0,
        layer,
        x: left(row.length, index),
        y: rowTop(layer + offset),
        ...TASK_NODE,
      });
    });
  });

  const nodeOf = new Map(
    nodes.map((node) => [node.kind === "task" ? node.task.id : node.cardId, node]),
  );
  const links: Array<{ from: BoardCardId; to: BoardCardId }> = [];
  for (const task of all) {
    for (const id of task.blockedBy) {
      if (kept.get(task.id)?.includes(id) || (!byId.has(id) && nodeOf.has(id))) {
        if (!links.some((link) => link.from === id && link.to === task.id)) {
          links.push({ from: id, to: task.id });
        }
      }
    }
  }

  // Arrows leaving or entering one card spread along its edge, in the order of the far ends.
  const centre = (id: BoardCardId) => {
    const node = nodeOf.get(id);
    return node === undefined ? 0 : node.x + node.width / 2;
  };
  const portX = (id: BoardCardId, other: BoardCardId, side: "from" | "to") => {
    const shared = links
      .filter((link) => link[side] === id)
      .map((link) => (side === "from" ? link.to : link.from))
      .toSorted((a, b) => centre(a) - centre(b));
    const index = shared.indexOf(other);
    return centre(id) + (index - (shared.length - 1) / 2) * PORT_SPREAD;
  };

  const edges = links.flatMap((link): Array<GraphEdge> => {
    const source = nodeOf.get(link.from);
    const target = nodeOf.get(link.to);
    if (source === undefined || target === undefined) return [];
    const sx = portX(link.from, link.to, "from");
    const sy = source.y + source.height;
    const tx = portX(link.to, link.from, "to");
    const ty = target.y;
    // The turn sits in the gap just above the card that waits, clear of the row it is in.
    const turn = ty - GAP_Y / 2;
    return [
      {
        from: link.from,
        to: link.to,
        draft: draftIds.has(link.from) || draftIds.has(link.to),
        external: !byId.has(link.from),
        path: sx === tx ? `M ${sx} ${sy} V ${ty}` : `M ${sx} ${sy} V ${turn} H ${tx} V ${ty}`,
        tip: { x: tx, y: ty },
      },
    ];
  });

  const height = rowTop(depth + offset) - GAP_Y + PAD;
  return { nodes, edges, width, height: Math.max(height, PAD * 2) };
}
