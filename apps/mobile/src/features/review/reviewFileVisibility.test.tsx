import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import { buildReviewParsedDiff, type ReviewRenderableFile } from "./reviewModel";
import { useReviewFileVisibility } from "./reviewFileVisibility";
import { useReviewSections } from "./useReviewSections";

const stored = vi.hoisted(() => ({
  expanded: undefined as ReadonlyArray<string> | undefined,
  viewed: undefined as ReadonlyArray<string> | undefined,
}));
vi.mock("./reviewState", () => ({
  setReviewSelectedSectionId: () => undefined,
  updateReviewExpandedFileIds: (
    _threadKey: string,
    _sectionId: string,
    update: (current: ReadonlyArray<string> | undefined) => ReadonlyArray<string> | undefined,
  ) => {
    stored.expanded = update(stored.expanded);
  },
  updateReviewViewedFileIds: (
    _threadKey: string,
    _sectionId: string,
    update: (current: ReadonlyArray<string> | undefined) => ReadonlyArray<string> | undefined,
  ) => {
    stored.viewed = update(stored.viewed);
  },
}));

function patch(path: string, line: string) {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`;
}

function files(diff: string): ReadonlyArray<ReviewRenderableFile> {
  const parsed = buildReviewParsedDiff(diff, "turn:3");
  if (parsed.kind !== "files") throw new Error("Expected structured diff");
  return parsed.files;
}

function visibility(
  current: ReadonlyArray<ReviewRenderableFile>,
  section: ReadonlyArray<ReviewRenderableFile> = current,
) {
  let result: ReturnType<typeof useReviewFileVisibility> | undefined;
  function Probe({ report }: { report: (value: typeof result) => void }) {
    report(
      useReviewFileVisibility({
        threadKey: "thread",
        sectionId: "turn:3",
        files: current,
        sectionFiles: section,
        cachedExpandedFileIds: stored.expanded,
        cachedViewedFileIds: stored.viewed,
      }),
    );
    return null;
  }
  renderToStaticMarkup(<Probe report={(value) => (result = value)} />);
  return result!;
}

it("keeps files the reader left open expanded when the section's diff changes", () => {
  stored.expanded = undefined;
  const before = files(patch("a.ts", "one") + patch("b.ts", "two"));
  visibility(before).toggleExpandedFile(before[0]!.id);
  expect(visibility(before).collapsedFileIds).toEqual([before[0]!.id]);

  const after = files(patch("a.ts", "changed") + patch("b.ts", "two"));
  const collapsedPaths = visibility(after).collapsedFileIds.map(
    (id) => after.find((file) => file.id === id)!.path,
  );
  expect(collapsedPaths).not.toContain("b.ts");
});

// Opening Review reads through these mocks; each diff read a mounted query would send is counted.
const review = vi.hoisted(() => ({ isRepo: true, reads: [] as Array<string> }));
vi.mock("@t3tools/client-runtime/state/filesystem", () => ({
  resolveFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("@t3tools/client-runtime/state/revisionedQuery", () => ({
  revisionedQuery: (query: unknown) => query,
  workingTreeStatusRevision: () => undefined,
  branchChangesStatusRevision: () => undefined,
}));
vi.mock("@t3tools/client-runtime/state/thread-checkpoints", () => ({
  deriveThreadCheckpointSummaries: () =>
    [1, 2].map((turn) => ({
      runId: `run-${turn}`,
      checkpointTurnCount: turn,
      checkpointRef: `ref-${turn}`,
      status: "ready",
      files: [{ path: "a.ts", kind: "modified", additions: 1, deletions: 0 }],
      assistantMessageId: null,
      completedAt: `2026-01-0${turn}T00:00:00.000Z`,
    })),
}));
vi.mock("../../state/preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.success({})), saveMobilePreferences: null };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => () => undefined }));
vi.mock("../../state/presentation", () => ({
  useEnvironmentConnection: () => ({ isReady: true, connection: null }),
}));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: () => ({ query: "session" }) },
}));
vi.mock("../../state/vcs", () => ({
  vcsEnvironment: { status: () => ({ query: "status" }) },
}));
vi.mock("../../state/review", async () => {
  const { Atom } = await import("effect/reactivity");
  const none = Atom.make([]);
  return {
    lastReviewGitSectionsAtom: () => none,
    reviewEnvironment: {
      diffPreview: (target: { readonly input: { readonly sourceKind: string } }) => ({
        query: "preview",
        kind: target.input.sourceKind,
      }),
    },
  };
});
vi.mock("../../state/reviewTurnDiffs", async () => {
  const { Atom } = await import("effect/reactivity");
  const none = Atom.make({});
  return { lastReviewTurnDiffsAtom: () => none };
});
vi.mock("../../state/use-thread-detail", () => ({
  useSelectedThreadProjection: () => ({ projection: {} }),
}));
vi.mock("../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: "/repo" }),
}));
vi.mock("../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({ selectedThreadProject: null }),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: { readonly query: string; readonly kind?: string } | null) => {
    const view = (data: unknown) => ({ data, error: null, isPending: false });
    if (query?.query === "status") return view({ isRepo: review.isRepo });
    if (query?.query !== "preview") return view(null);
    review.reads.push(`review.getDiffPreview:${query.kind}`);
    return view({ sources: [] });
  },
}));
vi.mock("../../state/queries", async () => {
  const { buildCheckpointDiffTargets } = await import("@t3tools/client-runtime/state/threads");
  return {
    useCheckpointDiff: (target: Parameters<typeof buildCheckpointDiffTargets>[0]) => {
      const { turn } = buildCheckpointDiffTargets(target);
      if (turn !== null) review.reads.push(`orchestration.getTurnDiff:${target.toTurnCount}`);
      return { data: null, error: null, isPending: false };
    },
  };
});

function openReview(selectedSectionId: string | null, isRepo = true) {
  review.isRepo = isRepo;
  review.reads = [];
  let result: ReturnType<typeof useReviewSections> | undefined;
  function Probe() {
    result = useReviewSections({
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("thread-1"),
      reviewCache: {
        threadKey: "thread",
        selectedSectionId,
        expandedFileIdsBySection: {},
        revealedLargeFileIdsBySection: {},
        viewedFileIdsBySection: {},
      },
    });
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return {
    reads: review.reads,
    menu: result!.reviewSections.map((section) => section.id),
    selected: result!.selectedSection?.id ?? null,
  };
}

it("opening Review reads only the shown section's diff", () => {
  expect(openReview(null).reads, "unselected review diffs fetched on open").toEqual([
    "review.getDiffPreview:branch-range",
  ]);
  const menu = ["turn:2", "turn:1", "git:working-tree", "git:branch-range"];
  expect(openReview("git:working-tree")).toEqual({
    reads: ["review.getDiffPreview:working-tree"],
    menu,
    selected: "git:working-tree",
  });
  expect(openReview("turn:2")).toEqual({
    reads: ["orchestration.getTurnDiff:2"],
    menu,
    selected: "turn:2",
  });
  expect(openReview(null, false)).toEqual({
    reads: ["orchestration.getTurnDiff:2"],
    menu: ["turn:2", "turn:1"],
    selected: "turn:2",
  });
});
