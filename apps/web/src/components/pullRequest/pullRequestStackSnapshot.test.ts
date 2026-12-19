import type { ThreadPullRequestLink } from "@t3tools/contracts";
import { ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { savedPullRequestStack, pullRequestStackView } from "./pullRequestStackSnapshot";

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
  linkedAt: "2026-09-09T10:00:00Z",
  snapshot: {
    title: "Top layer",
    headBranch: "top",
    baseBranch: "bottom",
    state: "open",
    isDraft: false,
    updatedAt: null,
    syncedAt: "2026-09-09T10:00:00Z",
  },
  stack: {
    kind: "native",
    id: "stack",
    number: 3,
    url: "https://github.com/acme/web/pull/3",
    base: "main",
    layers: [
      { number: 1, headBranch: "bottom", state: "open" },
      { number: 2, headBranch: "top", state: "open" },
    ],
  },
};

describe("saved stack navigation", () => {
  it("preserves all native layers even when only one has a linked snapshot, without action SHAs", () => {
    const saved = savedPullRequestStack([link], reference);
    expect(saved?.layers).toEqual([
      { number: 1, headBranch: "bottom", state: "open" },
      { number: 2, headBranch: "top", state: "open", title: "Top layer", isDraft: false },
    ]);
    expect(savedPullRequestStack([link], { ...reference, number: 1 })?.number).toBe(3);
  });
  it("prefers synced links over newer unsynced links for stacks and layer metadata", () => {
    const unsynced: ThreadPullRequestLink = {
      ...link,
      linkedAt: "2026-09-09T11:00:00Z",
      snapshot: null,
      stack: null,
    };
    const unsyncedSibling: ThreadPullRequestLink = {
      ...unsynced,
      number: 1,
      url: "https://github.com/acme/web/pull/1",
    };
    const newerSynced: ThreadPullRequestLink = {
      ...link,
      snapshot: {
        ...link.snapshot!,
        title: "Renamed top",
        isDraft: true,
        syncedAt: "2026-09-09T12:00:00Z",
      },
    };
    expect(savedPullRequestStack([link, unsynced], reference)?.layers[1]).toMatchObject({
      title: "Top layer",
      isDraft: false,
    });
    expect(
      savedPullRequestStack([link, unsyncedSibling], { ...reference, number: 1 })?.number,
    ).toBe(3);
    expect(
      savedPullRequestStack([link, unsynced, newerSynced], reference)?.layers[1],
    ).toMatchObject({
      title: "Renamed top",
      isDraft: true,
    });
    expect(
      savedPullRequestStack(
        [
          link,
          unsynced,
          {
            ...link,
            stack: null,
            snapshot: { ...link.snapshot!, syncedAt: "2026-09-09T12:00:00Z" },
          },
        ],
        reference,
      ),
    ).toBeNull();
    const malformedSynced: ThreadPullRequestLink = {
      ...link,
      stack: null,
      snapshot: { ...link.snapshot!, title: "Malformed", syncedAt: "not-a-date" },
    };
    expect(
      savedPullRequestStack([malformedSynced, newerSynced], reference)?.layers[1],
    ).toMatchObject({
      title: "Renamed top",
      isDraft: true,
    });
  });
  it("prefers refreshed data and honors a successful absence", () => {
    const saved = savedPullRequestStack([link], reference);
    const query = { data: saved, isSuccess: true, isPending: false, error: null };
    expect(pullRequestStackView(query, null)).toEqual({ data: saved, isFresh: true, notice: null });
    expect(pullRequestStackView({ ...query, data: null }, saved)).toEqual({
      data: null,
      isFresh: true,
      notice: null,
    });
    // A shown answer being read again may be one restored from the device, so it cannot clear a merge.
    expect(pullRequestStackView({ ...query, isPending: true }, saved).isFresh).toBe(false);
    expect(pullRequestStackView({ ...query, data: null, isPending: true }, saved)).toMatchObject({
      data: null,
      isFresh: false,
    });
  });
});
