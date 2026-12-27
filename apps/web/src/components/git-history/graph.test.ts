import { describe, expect, it } from "vite-plus/test";
import type { GitHistoryCommit } from "@t3tools/contracts";
import { historyGraph } from "./graph";

const commit = (sha: string, parents: string[]): GitHistoryCommit => ({
  sha,
  parents,
  author: "",
  authorEmail: "",
  authoredAt: "",
  committer: "",
  committerEmail: "",
  committedAt: "",
  subject: "",
});

describe("history graph", () => {
  it("joins merge parents without inventing edges through filtered or unloaded commits", () => {
    const graph = historyGraph([
      commit("merge", ["left", "right"]),
      commit("left", ["root"]),
      commit("right", ["root"]),
      commit("root", ["unloaded"]),
    ]);
    expect(graph[0]?.isMerge).toBe(true);
    expect(graph[1]?.isMerge).toBe(false);
    expect(graph[0]?.edges).toEqual([
      { from: 0, to: 0, missing: false },
      { from: 0, to: 1, missing: false },
    ]);
    expect(graph[0]?.edgeColors[0]).not.toBe(graph[0]?.edgeColors[1]);
    expect(graph[1]?.edges).toContainEqual({ from: 1, to: 1, missing: false });
    expect(graph[2]?.edges).toContainEqual({ from: 1, to: 0, missing: false });
    expect(graph[3]?.edges).toEqual([{ from: 0, to: 0, missing: true }]);
    expect(
      historyGraph([commit("merge", ["filtered"]), commit("root", [])])[0]?.edges[0]?.missing,
    ).toBe(true);
  });
});
