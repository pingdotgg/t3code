import type { VcsGraphCommit } from "@t3tools/contracts";

// Commits precede their parents (`git log --date-order`). Each pending SHA owns one lane.
export function layoutGitGraph<T extends Pick<VcsGraphCommit, "sha" | "parents">>(
  commits: readonly T[],
) {
  const visible = new Set(commits.map((commit) => commit.sha));
  const lanes: Array<string | null> = [];
  const freeLane = () => {
    const index = lanes.indexOf(null);
    return index === -1 ? lanes.length : index;
  };
  let maxLanes = 0;
  const rows = commits.map((commit) => {
    const incoming = lanes.indexOf(commit.sha);
    const lane = incoming === -1 ? freeLane() : incoming;
    lanes[lane] = null;
    const passing: number[] = [];
    lanes.forEach((sha, index) => {
      if (sha !== null) passing.push(index);
    });
    const outgoing: number[] = [];
    for (const parent of commit.parents) {
      if (!visible.has(parent)) continue;
      let target = lanes.indexOf(parent);
      if (target === -1) {
        target = outgoing.length === 0 ? lane : freeLane();
        lanes[target] = parent;
      }
      outgoing.push(target);
    }
    maxLanes = Math.max(maxLanes, lanes.length);
    while (lanes.at(-1) === null) lanes.pop();
    return { commit, lane, passing, incoming: incoming !== -1, outgoing };
  });
  return { rows, maxLanes };
}
