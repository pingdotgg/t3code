import {
  SourceControlProviderKind,
  type PullRequestReaction,
  type PullRequestReactionContent,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyPendingPullRequestReactions,
  canReactPullRequestComment,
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

  it("keeps only unsaved toggles the host has not reported yet", () => {
    const retained = retainPendingPullRequestReactions(
      [reaction({ viewerHasReacted: true }), reaction({ content: "rocket" })],
      new Map([
        ["heart", { reacted: true }],
        ["rocket", { reacted: true }],
        ["eyes", { reacted: true, saved: true }],
        ["laugh", { reacted: false }],
      ]),
    );
    expect([...retained]).toEqual([["rocket", { reacted: true }]]);
  });
});

describe("canReactPullRequestComment", () => {
  it("offers no reactions on a GitLab review verdict, which is not a note", () => {
    const gitlab = {
      provider: SourceControlProviderKind.make("gitlab"),
      capabilities: { reactions: true },
    };
    expect(canReactPullRequestComment(gitlab, { kind: "review" })).toBe(false);
    expect(canReactPullRequestComment(gitlab, { kind: "issue-comment" })).toBe(true);
  });
});
