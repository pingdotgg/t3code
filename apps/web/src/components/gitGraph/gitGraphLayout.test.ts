import { describe, expect, it } from "vite-plus/test";

import { type GitGraphLayoutCommit, layoutGitGraph } from "./gitGraphLayout.ts";

const c = (sha: string, ...parents: string[]): GitGraphLayoutCommit => ({ sha, parents });
const r = (
  sha: string,
  lane: number,
  passing: number[],
  incoming: number[],
  outgoing: number[],
) => ({ sha, lane, passing, incoming, outgoing });

describe("layoutGitGraph", () => {
  it.each([
    [
      "linear history in one lane",
      [c("c", "b"), c("b", "a"), c("a")],
      [r("c", 0, [], [], [0]), r("b", 0, [], [0], [0]), r("a", 0, [], [0], [])],
      1,
    ],
    [
      "parents outside the history window do not reserve lanes across the remaining rows",
      [c("m", "a", "older", "oldest"), c("a", "root")],
      [r("m", 0, [], [], [0]), r("a", 0, [], [0], [])],
      1,
    ],
    [
      "branch fork and merge",
      [c("m", "a", "f"), c("f", "r"), c("a", "r"), c("r")],
      [
        r("m", 0, [], [], [0, 1]),
        r("f", 1, [0], [1], [1]),
        r("a", 0, [1], [0], [1]),
        r("r", 1, [], [1], []),
      ],
      2,
    ],
    [
      "octopus merge",
      [c("o", "p1", "p2", "p3"), c("p1", "r"), c("p2", "r"), c("p3", "r"), c("r")],
      [
        r("o", 0, [], [], [0, 1, 2]),
        r("p1", 0, [1, 2], [0], [0]),
        r("p2", 1, [0, 2], [1], [0]),
        r("p3", 2, [0], [2], [0]),
        r("r", 0, [], [0], []),
      ],
      3,
    ],
    [
      "reuses a released middle lane",
      [c("m", "a", "f", "g"), c("f"), c("x"), c("a"), c("g")],
      [
        r("m", 0, [], [], [0, 1, 2]),
        r("f", 1, [0, 2], [1], []),
        r("x", 1, [0, 2], [], []),
        r("a", 0, [2], [0], []),
        r("g", 2, [], [2], []),
      ],
      3,
    ],
    [
      "first parent continues in the commit's own lane",
      [c("m", "a", "b"), c("a"), c("b", "p"), c("p")],
      [
        r("m", 0, [], [], [0, 1]),
        r("a", 0, [1], [0], []),
        r("b", 1, [], [1], [1]),
        r("p", 1, [], [1], []),
      ],
      2,
    ],
  ] as const)("%s", (_name, commits, rows, maxLanes) => {
    const layout = layoutGitGraph(commits);
    expect({
      rows: layout.rows.map(({ commit: { sha }, lane, passing, incoming, outgoing }) => ({
        sha,
        lane,
        passing,
        incoming,
        outgoing,
      })),
      maxLanes: layout.maxLanes,
    }).toEqual({ rows, maxLanes });
  });
});
