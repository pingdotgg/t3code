import { describe, expect, it } from "vite-plus/test";

import { layoutGitGraph } from "./gitGraphLayout.ts";

const c = (sha: string, ...parents: string[]) => ({ sha, parents });
const r = (
  sha: string,
  lane: number,
  passing: number[],
  incoming: boolean,
  outgoing: number[],
) => ({ sha, lane, passing, incoming, outgoing });

describe("layoutGitGraph", () => {
  it.each([
    [
      "linear history in one lane",
      [c("c", "b"), c("b", "a"), c("a")],
      [r("c", 0, [], false, [0]), r("b", 0, [], true, [0]), r("a", 0, [], true, [])],
      1,
    ],
    [
      "parents outside the history window do not reserve lanes across the remaining rows",
      [c("m", "a", "older", "oldest"), c("a", "root")],
      [r("m", 0, [], false, [0]), r("a", 0, [], true, [])],
      1,
    ],
    [
      "branch fork and merge",
      [c("m", "a", "f"), c("f", "r"), c("a", "r"), c("r")],
      [
        r("m", 0, [], false, [0, 1]),
        r("f", 1, [0], true, [1]),
        r("a", 0, [1], true, [1]),
        r("r", 1, [], true, []),
      ],
      2,
    ],
    [
      "octopus merge",
      [c("o", "p1", "p2", "p3"), c("p1", "r"), c("p2", "r"), c("p3", "r"), c("r")],
      [
        r("o", 0, [], false, [0, 1, 2]),
        r("p1", 0, [1, 2], true, [0]),
        r("p2", 1, [0, 2], true, [0]),
        r("p3", 2, [0], true, [0]),
        r("r", 0, [], true, []),
      ],
      3,
    ],
    [
      "reuses a released middle lane",
      [c("m", "a", "f", "g"), c("f"), c("x"), c("a"), c("g")],
      [
        r("m", 0, [], false, [0, 1, 2]),
        r("f", 1, [0, 2], true, []),
        r("x", 1, [0, 2], false, []),
        r("a", 0, [2], true, []),
        r("g", 2, [], true, []),
      ],
      3,
    ],
    [
      "first parent continues in the commit's own lane",
      [c("m", "a", "b"), c("a"), c("b", "p"), c("p")],
      [
        r("m", 0, [], false, [0, 1]),
        r("a", 0, [1], true, []),
        r("b", 1, [], true, [1]),
        r("p", 1, [], true, []),
      ],
      2,
    ],
  ] as const)("%s", (_name, commits, rows, maxLanes) => {
    const layout = layoutGitGraph(commits);
    expect(layout.maxLanes).toBe(maxLanes);
    expect(layout.rows.map(({ commit, ...row }) => ({ sha: commit.sha, ...row }))).toEqual(rows);
  });
});
