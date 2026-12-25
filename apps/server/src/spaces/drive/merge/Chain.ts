export interface ChainPair {
  readonly i: number;
  readonly j: number;
  readonly weight: number;
}

/**
 * The heaviest set of pairs rising in both `i` and `j`: a weighted common subsequence that costs
 * O(pairs log width), so long documents need no quadratic table.
 */
export function heaviestChain(
  pairs: ReadonlyArray<ChainPair>,
  width: number,
): ReadonlyArray<ChainPair> {
  interface Node {
    readonly pair: ChainPair;
    readonly total: number;
    readonly previous: Node | undefined;
  }
  // Fenwick tree of the best chain ending at or before each j.
  const tree: Array<Node | undefined> = Array.from({ length: width + 1 });
  // Ties go to the earlier `j`, so a run of identical paragraphs pairs the same way every time.
  const beats = (node: Node, other: Node | undefined) =>
    !other ||
    node.total > other.total ||
    (node.total === other.total && node.pair.j < other.pair.j);
  let best: Node | undefined;
  for (const pair of [...pairs].sort((a, b) => a.i - b.i || b.j - a.j)) {
    let previous: Node | undefined;
    for (let at = pair.j; at > 0; at -= at & -at) {
      const node = tree[at];
      if (node && beats(node, previous)) previous = node;
    }
    const node: Node = { pair, previous, total: pair.weight + (previous?.total ?? 0) };
    for (let at = pair.j + 1; at <= width; at += at & -at) {
      if (beats(node, tree[at])) tree[at] = node;
    }
    if (beats(node, best)) best = node;
  }
  const chain: Array<ChainPair> = [];
  for (let node = best; node; node = node.previous) chain.push(node.pair);
  return chain.reverse();
}
