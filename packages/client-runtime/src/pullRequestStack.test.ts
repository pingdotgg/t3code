import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestStack } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "vite-plus/test";

import {
  pullRequestLayerParams,
  pullRequestStackMergeLabel,
  pullRequestStackMergeScope,
  savedPullRequestStack,
  singlePullRequestMergeAllowed,
} from "./pullRequestStack.ts";

const stack: PullRequestStack = {
  id: "stack",
  number: 10,
  url: "https://github.com/acme/web/pull/10",
  base: "main",
  layers: [1, 2, 3].map((number) => ({
    number,
    headSha: `sha-${number}`,
    headBranch: `layer-${number}`,
    state: "open" as const,
    isDraft: false,
  })),
};
const reference = {
  projectId: ProjectId.make("project"),
  host: "github.com",
  repository: "acme/web",
  number: 2,
};
const link: ThreadPullRequestLink = {
  host: "github.com",
  repository: "acme/web",
  number: 2,
  url: "https://github.com/acme/web/pull/2",
  source: "manual",
  linkedAt: "2026-10-08T10:00:00Z",
  snapshot: {
    title: "Middle layer",
    headBranch: "layer-2",
    baseBranch: "layer-1",
    state: "open",
    isDraft: false,
    updatedAt: null,
    syncedAt: "2026-10-08T10:00:00Z",
  },
  stack: { ...stack, kind: "native" },
};

describe("stack merge scope", () => {
  it("merges only the prefix through the selected PR, preserving host order", () => {
    const scope = pullRequestStackMergeScope(stack, 2);
    expect(scope.position).toBe(2);
    expect(scope.heads).toEqual([
      { number: 1, headSha: "sha-1" },
      { number: 2, headSha: "sha-2" },
    ]);
    expect(scope.blocker).toBeNull();
    expect(pullRequestStackMergeScope(stack, 3).heads).toHaveLength(3);
  });
  it("excludes already merged layers from the expected head revisions", () => {
    const updated = {
      ...stack,
      layers: stack.layers.map((layer) =>
        layer.number === 1 ? { ...layer, state: "merged" as const, headSha: undefined } : layer,
      ),
    };
    expect(pullRequestStackMergeScope(updated, 2).heads).toEqual([{ number: 2, headSha: "sha-2" }]);
    expect(pullRequestStackMergeScope(updated, 2).blocker).toBeNull();
    expect(pullRequestStackMergeScope(updated, 1).blocker).toBe("no-open-layers");
  });
  it("blocks closed and draft dependencies, but permits them above the target", () => {
    const closed = {
      ...stack,
      layers: stack.layers.map((layer) =>
        layer.number === 2 ? { ...layer, state: "closed" as const } : layer,
      ),
    };
    expect(pullRequestStackMergeScope(closed, 3).blocker).toBe("closed-layers");
    expect(pullRequestStackMergeScope(closed, 1).blocker).toBeNull();
    const draft = {
      ...stack,
      layers: stack.layers.map((layer) =>
        layer.number === 2 ? { ...layer, isDraft: true } : layer,
      ),
    };
    expect(pullRequestStackMergeScope(draft, 3).blocker).toBe("draft-layers");
    expect(pullRequestStackMergeScope(draft, 1).blocker).toBeNull();
  });
  it("blocks missing revisions and a PR removed from the stack", () => {
    const unknown = {
      ...stack,
      layers: stack.layers.map((layer) => ({ ...layer, headSha: undefined })),
    };
    expect(pullRequestStackMergeScope(unknown, 2).blocker).toBe("missing-revisions");
    expect(pullRequestStackMergeScope(stack, 99).blocker).toBe("not-in-stack");
  });
  it("names one stack layer in the singular in the merge button label", () => {
    expect(pullRequestStackMergeLabel("Squash and merge", 1, 1)).toBe(
      "Squash and merge, 1 stack layer through #1",
    );
    expect(pullRequestStackMergeLabel("Squash and merge", 2, 2)).toBe(
      "Squash and merge, 2 stack layers through #2",
    );
  });
  it("waits for successful discovery before allowing a single PR merge on modern servers", () => {
    expect(
      singlePullRequestMergeAllowed({
        supportsStackActions: true,
        hasStack: false,
        isFresh: false,
      }),
    ).toBe(false);
    expect(
      singlePullRequestMergeAllowed({ supportsStackActions: true, hasStack: false, isFresh: true }),
    ).toBe(true);
    expect(
      singlePullRequestMergeAllowed({ supportsStackActions: true, hasStack: true, isFresh: true }),
    ).toBe(false);
    expect(
      singlePullRequestMergeAllowed({
        supportsStackActions: false,
        hasStack: false,
        isFresh: false,
      }),
    ).toBe(true);
  });
});

describe("stack layer navigation", () => {
  it("opens another layer without the summary of the layer it came from", () => {
    const route = {
      environmentId: "environment",
      projectId: "project",
      repository: "acme/web",
      host: "github.com",
      number: 2,
      initialSummary: { number: 2, url: "https://github.com/acme/web/pull/2" },
    };
    expect(pullRequestLayerParams(route, 3)).toEqual({
      environmentId: "environment",
      projectId: "project",
      repository: "acme/web",
      host: "github.com",
      number: 3,
    });
  });
});

describe("saved stack navigation", () => {
  it("keeps all saved layers and enriches titles without carrying action revisions", () => {
    const saved = savedPullRequestStack([link], reference);
    expect(saved?.layers).toHaveLength(3);
    expect(saved?.layers[1]).toMatchObject({ number: 2, title: "Middle layer", isDraft: false });
    expect(saved?.layers.every((layer) => layer.headSha === undefined)).toBe(true);
    expect(pullRequestStackMergeScope(saved!, 2).blocker).toBe("missing-revisions");
    expect(savedPullRequestStack([link], { ...reference, number: 3 })?.number).toBe(10);
  });
  it("never borrows membership from another host or repository", () => {
    expect(savedPullRequestStack([link], { ...reference, host: "enterprise.example" })).toBeNull();
    expect(savedPullRequestStack([link], { ...reference, repository: "other/web" })).toBeNull();
    expect(savedPullRequestStack([link], { ...reference, host: undefined })).toBeNull();
  });
  it("honors a newer removal rather than reviving an old stack", () => {
    const removed = {
      ...link,
      stack: null,
      snapshot: { ...link.snapshot!, syncedAt: "2026-10-08T11:00:00Z" },
    };
    expect(savedPullRequestStack([link, removed], reference)).toBeNull();
  });
  it("follows a newer sibling's stack when the exact link was saved before a layer was added", () => {
    const olderTwoLayers: ThreadPullRequestLink = {
      ...link,
      stack: { ...link.stack!, layers: link.stack!.layers.slice(0, 2) },
    };
    const newerSibling: ThreadPullRequestLink = {
      ...link,
      number: 1,
      snapshot: { ...link.snapshot!, syncedAt: "2026-10-08T12:00:00Z" },
    };
    expect(
      savedPullRequestStack([olderTwoLayers, newerSibling], reference)?.layers.map(
        (layer) => layer.number,
      ),
    ).toEqual([1, 2, 3]);
  });
  it("ignores dismissed tombstones so they neither revive a stack nor shadow a live link", () => {
    const dismissedWithStack: ThreadPullRequestLink = {
      ...link,
      source: "stack-dismissed",
    };
    expect(savedPullRequestStack([dismissedWithStack], reference)).toBeNull();
    const newerDismissedWithoutStack: ThreadPullRequestLink = {
      ...link,
      source: "stack-dismissed",
      linkedAt: "2026-10-08T12:00:00Z",
      snapshot: null,
      stack: null,
    };
    expect(savedPullRequestStack([link, newerDismissedWithoutStack], reference)?.number).toBe(10);
  });
});
