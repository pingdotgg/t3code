import { EnvironmentId } from "@t3tools/contracts";
import { buildReviewCommentContextRecord } from "@t3tools/shared/reviewCommentFormat";
import { expect, it } from "vite-plus/test";

import {
  reviewCommentUpdates,
  reviewFilePatchQueries,
  reviewGitRepository,
  reviewSectionForRepository,
} from "./review.ts";

it("builds each row's patch query once and carries the row's rename and change type", () => {
  const targets: Array<unknown> = [];
  const queryAt = reviewFilePatchQueries(
    (target) => {
      targets.push(target);
      return { path: target.input.request.file.path };
    },
    {
      environmentId: EnvironmentId.make("environment"),
      files: [
        { path: "a.txt", previousPath: null },
        { path: "b.txt", previousPath: "old.txt", changeType: "rename-changed" },
      ],
      sourceKind: "working-tree",
      input: {
        cacheKey: "scope",
        preview: { cwd: "/project" },
        request: { cwd: "/project", baseRef: "HEAD", ignoreWhitespace: true },
      },
    },
  );

  const renamed = queryAt(1);
  expect(queryAt(1)).toBe(renamed);
  expect(queryAt(0)).toEqual({ path: "a.txt" });
  expect(queryAt(0)).toBe(queryAt(0));
  expect(queryAt(2)).toBeNull();
  expect(targets).toEqual([
    {
      environmentId: "environment",
      input: {
        cacheKey: "scope",
        preview: { cwd: "/project" },
        request: {
          cwd: "/project",
          baseRef: "HEAD",
          ignoreWhitespace: true,
          file: {
            path: "b.txt",
            previousPath: "old.txt",
            changeType: "rename-changed",
            sourceKind: "working-tree",
          },
        },
      },
    },
    {
      environmentId: "environment",
      input: {
        cacheKey: "scope",
        preview: { cwd: "/project" },
        request: {
          cwd: "/project",
          baseRef: "HEAD",
          ignoreWhitespace: true,
          file: { path: "a.txt", previousPath: null, sourceKind: "working-tree" },
        },
      },
    },
  ]);
});

it("isolates Git comments and file state when a thread changes its root checkout", () => {
  const root = (threadCwd: string) =>
    reviewGitRepository({
      checkout: { changed: [], listing: null, isRepo: true, listingPending: false },
      threadCwd,
      threadName: "Project",
      savedPath: null,
    });
  const section = { id: "git:working-tree", kind: "working-tree", title: "Uncommitted" };
  const original = reviewSectionForRepository(section, root("/project"));
  const moved = reviewSectionForRepository(section, root("/worktree"));
  expect(moved.id).not.toBe(original.id);
  expect(moved.title).toBe(section.title);
  const turn = { id: "turn:1", kind: "turn", title: "Turn 1" };
  expect(reviewSectionForRepository(turn, root("/worktree"))).toBe(turn);
});

it.each(["working-tree", "branch-range"])(
  "recovers legacy %s quotes only on request in the matching root diff",
  (kind) => {
    const cwd = "/project";
    const section = { id: `git:${kind}`, kind, title: "Changes" };
    const repository = reviewGitRepository({
      checkout: { changed: [], listing: null, isRepo: true, listingPending: false },
      threadCwd: cwd,
      threadName: "Project",
      savedPath: null,
    });
    const { id } = reviewSectionForRepository(section, repository);
    const row = {
      kind: "line",
      change: "add",
      oldLineNumber: null,
      newLineNumber: 1,
      oldPosition: 1,
      newPosition: 1,
      content: "quoted",
    } as const;
    const comment = buildReviewCommentContextRecord(
      {
        sectionId: section.id,
        sectionTitle: section.title,
        filePath: "a.ts",
        lines: [row],
        startIndex: 0,
        endIndex: 0,
      },
      "Check this",
    );
    const file = { path: comment.filePath, rows: [row] };
    const recovery = { rootCwd: cwd };
    expect(reviewCommentUpdates(id, [comment], [file])).toBeNull();
    expect(reviewCommentUpdates(id, [comment], [file], { rootCwd: "/other" })).toBeNull();
    expect(reviewCommentUpdates(id, [comment], [{ ...file, rows: [] }], recovery)).toBeNull();
    const restored = reviewCommentUpdates(id, [comment], [file], recovery)?.get(comment.contextId);
    expect(restored).toEqual({ ...comment, sectionId: id });
    const shifted = {
      ...file,
      rows: [
        { ...row, content: "new" },
        { ...row, newLineNumber: 2, newPosition: 2 },
      ],
    };
    expect(
      reviewCommentUpdates(id, [comment], [shifted], recovery)?.get(comment.contextId),
    ).toMatchObject({ sectionId: id, startIndex: 1, rangeLabel: "+2" });
  },
);
