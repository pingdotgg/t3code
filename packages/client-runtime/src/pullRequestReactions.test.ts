import { type PullRequestReaction, type PullRequestReactionContent } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyPendingPullRequestReactions,
  retainPendingPullRequestReactions,
} from "./pullRequestReactions.ts";

function reaction(overrides: Partial<PullRequestReaction> = {}): PullRequestReaction {
  return {
    content: "heart",
    count: 1,
    actors: ["octocat"],
    viewerHasReacted: false,
    ...overrides,
  };
}

describe("pending reactions", () => {
  const pending = (entries: ReadonlyArray<readonly [PullRequestReactionContent, boolean]>) =>
    new Map(entries.map(([content, reacted]) => [content, { reacted }] as const));

  it("adds a reaction nobody had yet, in picker order", () => {
    const applied = applyPendingPullRequestReactions(
      [reaction({ content: "rocket", count: 2, actors: ["a", "b"] })],
      pending([["thumbs-up", true]]),
    );
    expect(applied).toEqual([
      { content: "thumbs-up", count: 1, actors: [], viewerHasReacted: true },
      { content: "rocket", count: 2, actors: ["a", "b"], viewerHasReacted: false },
    ]);
  });

  it("joins and leaves an existing reaction, and drops the pill nobody is left on", () => {
    expect(
      applyPendingPullRequestReactions(
        [reaction({ count: 2, actors: ["a", "b"] })],
        pending([["heart", true]]),
      ),
    ).toEqual([{ content: "heart", count: 3, actors: ["a", "b"], viewerHasReacted: true }]);
    expect(
      applyPendingPullRequestReactions(
        [reaction({ count: 2, actors: ["a", "b"], viewerHasReacted: true })],
        pending([["heart", false]]),
      ),
    ).toEqual([{ content: "heart", count: 1, actors: ["a", "b"], viewerHasReacted: false }]);
    expect(
      applyPendingPullRequestReactions(
        [reaction({ count: 1, viewerHasReacted: true })],
        pending([["heart", false]]),
      ),
    ).toEqual([]);
  });

  it("keeps toggles the host has not reported yet, including saved ones across stale snapshots", () => {
    const retained = retainPendingPullRequestReactions(
      [reaction({ viewerHasReacted: true }), reaction({ content: "rocket" })],
      new Map([
        ["heart", { reacted: true }],
        ["rocket", { reacted: true }],
        ["eyes", { reacted: true, saved: true }],
        ["laugh", { reacted: false }],
      ]),
    );
    expect([...retained]).toEqual([
      ["rocket", { reacted: true }],
      ["eyes", { reacted: true, saved: true }],
    ]);
  });

  it("drops a saved removal only once the host reports the reaction absent", () => {
    const pendingRemove = new Map<
      PullRequestReactionContent,
      { reacted: boolean; saved?: boolean }
    >([["heart", { reacted: false, saved: true }]]);
    expect([
      ...retainPendingPullRequestReactions([reaction({ viewerHasReacted: true })], pendingRemove),
    ]).toEqual([["heart", { reacted: false, saved: true }]]);
    expect([...retainPendingPullRequestReactions([reaction()], pendingRemove)]).toEqual([]);
  });
});
