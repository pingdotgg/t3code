export interface GitGraphLayoutCommit {
  readonly sha: string;
  readonly parents: ReadonlyArray<string>;
}

export interface GitGraphRowLayout<T extends GitGraphLayoutCommit> {
  readonly commit: T;
  readonly lane: number;
  readonly passing: ReadonlyArray<number>;
  readonly incoming: ReadonlyArray<number>;
  readonly outgoing: ReadonlyArray<number>;
}

const freeLane = (lanes: ReadonlyArray<string | null>) => {
  const i = lanes.indexOf(null);
  return i === -1 ? lanes.length : i;
};

// Expects commits in newest-first topological order (`git log --date-order`).
export function layoutGitGraph<T extends GitGraphLayoutCommit>(commits: ReadonlyArray<T>) {
  const visible = new Set(commits.map((commit) => commit.sha));
  const lanes: Array<string | null> = [];
  let maxLanes = 0;
  const rows: Array<GitGraphRowLayout<T>> = [];

  for (const commit of commits) {
    const incoming: number[] = [];
    const passing: number[] = [];
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] === commit.sha) {
        incoming.push(i);
        lanes[i] = null;
      } else if (lanes[i] !== null) {
        passing.push(i);
      }
    }
    const lane = incoming[0] ?? freeLane(lanes);
    let maxRowLane = Math.max(lane, lanes.length - 1);
    const outgoing = commit.parents
      .filter((parent) => visible.has(parent))
      .map((parent, idx) => {
        let target = lanes.indexOf(parent);
        if (target === -1) {
          target = idx === 0 ? lane : freeLane(lanes);
          lanes[target] = parent;
        }
        if (target > maxRowLane) maxRowLane = target;
        return target;
      });
    rows.push({ commit, lane, passing, incoming, outgoing });
    if (maxRowLane + 1 > maxLanes) maxLanes = maxRowLane + 1;
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop();
  }

  return { rows, maxLanes };
}
