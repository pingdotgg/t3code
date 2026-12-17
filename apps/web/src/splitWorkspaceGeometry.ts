import * as Schema from "effect/Schema";

export const SplitAxis = Schema.Literals(["columns", "rows"]);
export type SplitAxis = typeof SplitAxis.Type;
export type SplitEdge = "left" | "right" | "top" | "bottom";
export type SplitPlacement = SplitEdge | "center";
export type SplitPreset = SplitAxis | "beside" | "above" | "grid";

export type SplitTree =
  | { readonly pane: string }
  | {
      readonly axis: SplitAxis;
      readonly ratio: number;
      readonly first: SplitTree;
      readonly second: SplitTree;
    };

export const SplitTreeSchema: Schema.Codec<SplitTree> = Schema.Union([
  Schema.Struct({ pane: Schema.String }),
  Schema.Struct({
    axis: SplitAxis,
    ratio: Schema.Number,
    first: Schema.suspend(() => SplitTreeSchema),
    second: Schema.suspend(() => SplitTreeSchema),
  }),
]);

export interface SplitBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export const fullSplitBounds: SplitBounds = { x: 0, y: 0, width: 1, height: 1 };

export function splitRatio(value: number) {
  return Number.isFinite(value) ? Math.min(0.75, Math.max(0.25, value)) : 0.5;
}

function branch(axis: SplitAxis, first: SplitTree, second: SplitTree, ratio = 0.5): SplitTree {
  return { axis, first, second, ratio: splitRatio(ratio) };
}

function line(panes: readonly string[], axis: SplitAxis): SplitTree | null {
  const first = panes[0];
  if (first === undefined) return null;
  const rest = line(panes.slice(1), axis);
  return rest ? branch(axis, { pane: first }, rest, 1 / panes.length) : { pane: first };
}

export function presetSplitTree(panes: readonly string[], preset: SplitPreset): SplitTree | null {
  if (preset === "columns" || preset === "rows") return line(panes, preset);

  const horizontal = preset === "above" || preset === "grid";
  const first = line(panes.slice(0, preset === "grid" ? 2 : 1), horizontal ? "columns" : "rows");
  const second = line(panes.slice(preset === "grid" ? 2 : 1), horizontal ? "columns" : "rows");
  return first && second ? branch(horizontal ? "rows" : "columns", first, second) : first;
}

export function restoreSplitTree(tree: SplitTree, available: Set<string>): SplitTree | null {
  if ("pane" in tree) return available.delete(tree.pane) ? tree : null;
  const first = restoreSplitTree(tree.first, available);
  const second = restoreSplitTree(tree.second, available);
  return first && second ? branch(tree.axis, first, second, tree.ratio) : (first ?? second);
}

export function splitTreePanes(tree: SplitTree): readonly string[] {
  return "pane" in tree
    ? [tree.pane]
    : [...splitTreePanes(tree.first), ...splitTreePanes(tree.second)];
}

export function removeSplitTreePane(tree: SplitTree, pane: string): SplitTree | null {
  if ("pane" in tree) return tree.pane === pane ? null : tree;
  const first = removeSplitTreePane(tree.first, pane);
  const second = removeSplitTreePane(tree.second, pane);
  const next = first && second ? { ...tree, first, second } : (first ?? second);
  // Collapsing a perpendicular split can expose more columns without freeing any width.
  return next && inRun(tree, tree.axis, pane) ? balanceRun(next, tree.axis) : next;
}

function mapLeaves(
  tree: SplitTree,
  map: (leaf: SplitTree & { pane: string }) => SplitTree,
): SplitTree {
  if ("pane" in tree) return map(tree);
  return { ...tree, first: mapLeaves(tree.first, map), second: mapLeaves(tree.second, map) };
}

function runLength(node: SplitTree, axis: SplitAxis): number {
  return "pane" in node || node.axis !== axis
    ? 1
    : runLength(node.first, axis) + runLength(node.second, axis);
}

function balanceRun(node: SplitTree, axis: SplitAxis): SplitTree {
  if ("pane" in node || node.axis !== axis) return node;
  return branch(
    axis,
    balanceRun(node.first, axis),
    balanceRun(node.second, axis),
    runLength(node.first, axis) / runLength(node, axis),
  );
}

function inRun(tree: SplitTree, axis: SplitAxis, pane: string): boolean {
  if ("pane" in tree) return tree.pane === pane;
  return tree.axis === axis && (inRun(tree.first, axis, pane) || inRun(tree.second, axis, pane));
}

function equalizeRun(tree: SplitTree, axis: SplitAxis, pane: string): SplitTree {
  if ("pane" in tree) return tree;
  if (inRun(tree, axis, pane)) return balanceRun(tree, axis);
  return {
    ...tree,
    first: equalizeRun(tree.first, axis, pane),
    second: equalizeRun(tree.second, axis, pane),
  };
}

export function placeSplitTreePane(
  tree: SplitTree,
  source: string,
  destination: string,
  placement: SplitPlacement,
  moving: boolean,
): SplitTree {
  if (source === destination) return tree;
  if (placement === "center") {
    return mapLeaves(tree, (leaf) => {
      if (leaf.pane === destination) return { pane: source };
      return leaf.pane === source ? { pane: destination } : leaf;
    });
  }
  const remaining = moving ? (removeSplitTreePane(tree, source) ?? tree) : tree;
  const axis = placement === "left" || placement === "right" ? "columns" : "rows";
  const before = placement === "left" || placement === "top";
  const placed = mapLeaves(remaining, (leaf) => {
    if (leaf.pane !== destination) return leaf;
    const incoming = { pane: source };
    return branch(axis, before ? incoming : leaf, before ? leaf : incoming);
  });
  return equalizeRun(placed, axis, source);
}

export function splitPlacement(
  x: number,
  y: number,
  allowCenter: boolean,
  preferredAxis: SplitAxis,
): SplitPlacement {
  const byColumn = Math.min(x, 1 - x);
  const byRow = Math.min(y, 1 - y);
  if (byColumn > 0.27 && byRow > 0.27) {
    if (allowCenter) return "center";
    return preferredAxis === "columns" ? (x < 0.5 ? "left" : "right") : y < 0.5 ? "top" : "bottom";
  }
  return byColumn < byRow ? (x < 0.5 ? "left" : "right") : y < 0.5 ? "top" : "bottom";
}

export function resizeSplitTree(tree: SplitTree, path: string, ratio: number): SplitTree {
  if ("pane" in tree) return tree;
  if (path === "") return { ...tree, ratio: splitRatio(ratio) };
  return path[0] === "0"
    ? { ...tree, first: resizeSplitTree(tree.first, path.slice(1), ratio) }
    : { ...tree, second: resizeSplitTree(tree.second, path.slice(1), ratio) };
}

export function splitGeometry(tree: SplitTree | null) {
  const panes = new Map<string, SplitBounds>();
  const dividers: {
    readonly path: string;
    readonly axis: SplitAxis;
    readonly ratio: number;
    readonly bounds: SplitBounds;
  }[] = [];

  function visit(node: SplitTree, bounds: SplitBounds, path: string) {
    if ("pane" in node) {
      panes.set(node.pane, bounds);
      return;
    }
    dividers.push({ path, axis: node.axis, ratio: node.ratio, bounds });
    if (node.axis === "columns") {
      const width = bounds.width * node.ratio;
      visit(node.first, { ...bounds, width }, path + "0");
      visit(
        node.second,
        { ...bounds, x: bounds.x + width, width: bounds.width - width },
        path + "1",
      );
    } else {
      const height = bounds.height * node.ratio;
      visit(node.first, { ...bounds, height }, path + "0");
      visit(
        node.second,
        { ...bounds, y: bounds.y + height, height: bounds.height - height },
        path + "1",
      );
    }
  }

  if (tree) visit(tree, fullSplitBounds, "");
  return { panes, dividers };
}

export type SplitDirection = "left" | "right" | "up" | "down";

/**
 * The adjacent panel on that side. A panel spanning the whole side has none, so it falls back to the
 * panel centered that way, as in two beside one. Ties go to the most recently used panel, then to the
 * top or left one.
 */
export function neighborSplitPane(
  panes: ReadonlyMap<string, SplitBounds>,
  from: string,
  direction: SplitDirection,
  recent: readonly string[] = [],
): string | null {
  const origin = panes.get(from);
  if (!origin) return null;
  const horizontal = direction === "left" || direction === "right";
  const forward = direction === "right" || direction === "down";
  const [main, size, cross, crossSize] = horizontal
    ? (["x", "width", "y", "height"] as const)
    : (["y", "height", "x", "width"] as const);
  const epsilon = 1e-6;
  type Candidate = { id: string; distance: number; rank: number; offset: number };
  const closer = (best: Candidate | null, id: string, distance: number, offset: number) => {
    const used = recent.indexOf(id);
    const rank = used < 0 ? recent.length : used;
    return !best ||
      distance < best.distance - epsilon ||
      (distance < best.distance + epsilon &&
        (rank < best.rank || (rank === best.rank && offset < best.offset)))
      ? { id, distance, rank, offset }
      : best;
  };
  let best: Candidate | null = null;
  for (const [id, bounds] of panes) {
    const distance = forward
      ? bounds[main] - (origin[main] + origin[size])
      : origin[main] - (bounds[main] + bounds[size]);
    const overlap =
      Math.min(origin[cross] + origin[crossSize], bounds[cross] + bounds[crossSize]) -
      Math.max(origin[cross], bounds[cross]);
    if (id === from || distance < -epsilon || overlap <= epsilon) continue;
    best = closer(best, id, distance, bounds[cross]);
  }
  if (best) return best.id;
  const center = (bounds: SplitBounds) => ({
    main: bounds[main] + bounds[size] / 2,
    cross: bounds[cross] + bounds[crossSize] / 2,
  });
  const start = center(origin);
  for (const [id, bounds] of panes) {
    const end = center(bounds);
    const distance = forward ? end.main - start.main : start.main - end.main;
    if (distance <= epsilon) continue;
    best = closer(best, id, distance, Math.abs(end.cross - start.cross));
  }
  return best?.id ?? null;
}
