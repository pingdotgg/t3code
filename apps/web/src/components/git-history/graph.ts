import type { GitHistoryCommit } from "@t3tools/contracts";

export const GRAPH_LANE_PALETTE = [
  "#3b82f6",
  "#10b981",
  "#f59e0b",
  "#a855f7",
  "#ec4899",
  "#06b6d4",
  "#84cc16",
  "#f97316",
] as const;

export interface GraphEdge {
  readonly from: number;
  readonly to: number;
  readonly missing: boolean;
}

export interface GraphRow {
  readonly lane: number;
  readonly lanes: number;
  readonly laneColor: number;
  readonly isMerge: boolean;
  readonly edges: readonly GraphEdge[];
  readonly edgeColors: readonly number[];
  readonly edgeKeys: readonly string[];
}

export function historyGraph(commits: readonly GitHistoryCommit[]): GraphRow[] {
  const visible = new Set(commits.map((commit) => commit.sha));
  const lanes: string[] = [];
  const laneColors: number[] = [];
  let nextColor = 0;
  const allocColor = () => {
    const color = nextColor % GRAPH_LANE_PALETTE.length;
    nextColor += 1;
    return color;
  };

  const rows = commits.map((commit) => {
    let lane = lanes.indexOf(commit.sha);
    if (lane === -1) {
      lane = lanes.length;
      lanes.push(commit.sha);
      laneColors.push(allocColor());
    }
    const commitColor = laneColors[lane] ?? 0;
    const before = [...lanes];
    const beforeColors = [...laneColors];
    lanes.splice(lane, 1);
    laneColors.splice(lane, 1);

    const parents = commit.parents.filter((parent) => visible.has(parent));
    for (const [index, parent] of parents.entries()) {
      if (!lanes.includes(parent)) {
        const insertAt = Math.min(lane + index, lanes.length);
        lanes.splice(insertAt, 0, parent);
        laneColors.splice(insertAt, 0, index === 0 ? commitColor : allocColor());
      }
    }

    const edges: GraphEdge[] = [];
    const edgeColors: number[] = [];
    const edgeKeys: string[] = [];
    for (const [from, sha] of before.entries()) {
      if (sha === commit.sha) continue;
      const to = lanes.indexOf(sha);
      edges.push({ from, to, missing: false });
      edgeColors.push(beforeColors[from] ?? 0);
      edgeKeys.push(`pass:${from}:${to}:${sha}`);
    }
    for (const [index, parent] of commit.parents.entries()) {
      const to = lanes.indexOf(parent);
      edges.push({ from: lane, to: to < 0 ? lane : to, missing: to < 0 });
      const parentColor =
        to >= 0 ? (laneColors[to] ?? commitColor) : index === 0 ? commitColor : allocColor();
      edgeColors.push(parentColor);
      edgeKeys.push(`parent:${lane}:${to}:${parent}`);
    }

    return {
      lane,
      lanes: Math.max(before.length, lanes.length),
      laneColor: commitColor,
      isMerge: commit.parents.length > 1,
      edges,
      edgeColors,
      edgeKeys,
    };
  });

  const width = Math.max(2, ...rows.map((row) => row.lanes));
  return rows.map((row) => ({ ...row, lanes: width }));
}
