import { describe, expect, it } from "vite-plus/test";
import {
  resolveReviewSelectedSectionId,
  reviewRepositoryDiscoveryVisibility,
  reviewDefaultSectionFor,
  resolveReviewRepository,
  reviewGitPreviewInput,
  reviewGitSectionId,
  reviewRepositoryLabel,
  repositoryInlineComment,
} from "./reviewRepositories.ts";

function makeSection(id: string) {
  return {
    id,
    kind: id.startsWith("turn:") ? ("turn" as const) : ("branch-range" as const),
  };
}

it.each([
  ["git:branch-range", null, false, { showRecovery: false, showError: true }],
  ["turn:2", "turn:2", true, { showRecovery: false, showError: false }],
  ["turn:2", null, true, { showRecovery: true, showError: true }],
  [null, null, false, { showRecovery: false, showError: true }],
] as const)(
  "chooses the repository discovery notice for section %s",
  (id, saved, unresolved, expected) => {
    expect(
      reviewRepositoryDiscoveryVisibility(id ? makeSection(id) : null, saved, unresolved),
    ).toEqual(expected);
  },
);

describe("resolveReviewSelectedSectionId", () => {
  const turn = makeSection("turn:2");
  const changes = makeSection("git:branch-range");

  it("shows Changes before anything is picked, not the first section", () => {
    expect(resolveReviewSelectedSectionId([turn, changes], null)).toBe("git:branch-range");
    const childChanges = { ...changes, id: "git:branch-range:packages/auth" };
    expect(resolveReviewSelectedSectionId([turn, childChanges], null)).toBe(childChanges.id);
    expect(
      resolveReviewSelectedSectionId([turn, childChanges], "git:branch-range:packages/ui"),
    ).toBe(childChanges.id);
  });

  it("shows the default while the picked section loads and returns to the pick once it does", () => {
    expect(resolveReviewSelectedSectionId([changes], "turn:2")).toBe("git:branch-range");
    expect(resolveReviewSelectedSectionId([turn, changes], "turn:2")).toBe("turn:2");
  });

  it("opens on the kind picked last, falling back to Changes while it is missing", () => {
    const olderTurn = makeSection("turn:1");
    const sections = [turn, olderTurn, changes];
    expect(reviewDefaultSectionFor(sections, "turn:2")).toBe("latest-turn");
    expect(reviewDefaultSectionFor(sections, "turn:1")).toBeNull();
    expect(reviewDefaultSectionFor(sections, "git:branch-range")).toBe("branch-range");
    expect(resolveReviewSelectedSectionId(sections, null, "latest-turn")).toBe("turn:2");
    expect(resolveReviewSelectedSectionId([changes], null, "latest-turn")).toBe("git:branch-range");
    expect(resolveReviewSelectedSectionId(sections, "turn:1", "latest-turn")).toBe("turn:1");
  });
});

it("keeps the workspace and a nested checkout separate across discovery retries", () => {
  const root = { cwd: "/work/apps", name: "apps", branch: "main", path: "" };
  const child = {
    cwd: "/work/apps/packages/auth",
    name: "auth",
    branch: null,
    path: "packages/auth",
  };
  const input = {
    threadCwd: root.cwd,
    projectName: "Atlas",
    requestedCwd: undefined,
    discovery: { repositories: [root, child], truncated: false },
    settledSuccess: true,
  };
  const workspace = resolveReviewRepository(input);
  expect(reviewRepositoryLabel(workspace.selectedRepository!)).toBe("Atlas: main");
  expect(
    reviewGitPreviewInput(workspace.reviewCwd!, "working-tree", workspace.repositoryPath),
  ).toEqual({
    cwd: root.cwd,
    sourceKind: "working-tree",
  });

  const selected = { ...input, requestedCwd: child.cwd };
  const choice = resolveReviewRepository(selected);
  expect(reviewRepositoryLabel(choice.selectedRepository!)).toBe("auth: HEAD");
  for (const kind of ["working-tree", "branch-range"] as const) {
    expect(reviewGitPreviewInput(choice.reviewCwd!, kind, choice.repositoryPath)).toEqual({
      cwd: child.cwd,
      sourceKind: kind,
      requireRepositoryRoot: true,
    });
    expect(reviewGitSectionId(kind, choice.repositoryPath)).toBe(`git:${kind}:packages/auth`);
  }
  const comment = { filePath: "packages/auth/src/policy.ts" };
  expect(repositoryInlineComment(comment, choice.repositoryPath).filePath).toBe("src/policy.ts");
  expect(repositoryInlineComment(comment, workspace.repositoryPath)).toBe(comment);

  for (const result of [
    { discovery: null, settledSuccess: false },
    { discovery: { repositories: [root], truncated: true }, settledSuccess: true },
    { discovery: { repositories: [root], truncated: false }, settledSuccess: false },
  ]) {
    expect(resolveReviewRepository({ ...selected, ...result })).toMatchObject({
      reviewCwd: null,
      repositoryMissing: false,
      repositoryUnresolved: true,
    });
  }
  expect(
    resolveReviewRepository({ ...selected, discovery: { repositories: [root], truncated: false } }),
  ).toMatchObject({
    reviewCwd: root.cwd,
    repositoryMissing: true,
    repositoryUnresolved: false,
  });
});
