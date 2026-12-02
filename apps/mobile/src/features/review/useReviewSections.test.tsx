import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  workspaceCwd: "/checkout/workspace",
  childCwd: "/checkout/workspace/auth",
  childInsertions: 1,
  previewRevisions: new Map<string, string | undefined>(),
  clearSection: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => [] }));
vi.mock("@t3tools/client-runtime/state/filesystem", () => ({
  resolveFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("@t3tools/client-runtime/state/revisionedQuery", async (load) => ({
  ...(await load<typeof import("@t3tools/client-runtime/state/revisionedQuery")>()),
  revisionedQuery: (query: object, _revision: null, options: { detail?: string }) => ({
    ...query,
    ...options,
  }),
}));
vi.mock("../../state/queries", () => ({
  useCheckpointDiff: () => ({ data: null, error: null, isPending: false }),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: { kind: string; cwd: string; detail?: string } | null) => {
    let data = null;
    if (query?.kind === "repositories") {
      data = {
        repositories: [
          { cwd: fixture.workspaceCwd, path: "", name: "checkout", branch: "main" },
          { cwd: fixture.childCwd, path: "auth", name: "auth", branch: "main" },
        ],
        truncated: false,
      };
    } else if (query?.kind === "status") {
      data = {
        refName: "main",
        workingTree: {
          insertions: query.cwd === fixture.childCwd ? fixture.childInsertions : 1,
          deletions: 0,
          files: [],
        },
      };
    } else if (query?.kind === "working-tree") {
      fixture.previewRevisions.set(query.cwd, query.detail);
    }
    return { data, error: null, isPending: false, successResult: data };
  },
}));
vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: () => ({ isReady: true, presentation: null }),
}));
vi.mock("../../state/review", () => ({
  lastReviewGitSectionsAtom: () => null,
  reviewEnvironment: {
    repositories: () => ({ kind: "repositories" }),
    diffPreview: ({ input }: { input: { cwd: string; sourceKind: string } }) => ({
      kind: input.sourceKind,
      cwd: input.cwd,
    }),
  },
}));
vi.mock("../../state/reviewTurnDiffs", () => ({
  lastReviewTurnDiffsAtom: () => null,
  reviewTurnDiffText: () => null,
}));
vi.mock("../../state/session", () => ({ environmentSession: { sessionStateAtom: () => null } }));
vi.mock("../../state/use-thread-detail", () => ({ useSelectedThreadProjection: () => null }));
vi.mock("../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: fixture.workspaceCwd }),
}));
vi.mock("../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({ selectedThreadProject: null }),
}));
vi.mock("../../state/vcs", () => ({
  vcsEnvironment: {
    status: ({ input }: { input: { cwd: string } }) => ({ kind: "status", cwd: input.cwd }),
  },
}));
vi.mock("./reviewState", () => ({ setReviewSelectedSectionId: fixture.clearSection }));

import { useReviewSections } from "./useReviewSections";

it("refreshes the child working-tree preview when only the child's status changes", () => {
  fixture.childInsertions = 1;
  fixture.previewRevisions.clear();
  fixture.clearSection.mockClear();
  const root = createRoot(document.createElement("div"));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let selectRepository: ReturnType<typeof useReviewSections>["selectRepository"] = () => {};
  function Consumer() {
    selectRepository = useReviewSections({
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      reviewCache: {
        threadKey: "thread",
        selectedSectionId: "git:working-tree",
        expandedFileIdsBySection: {},
        revealedLargeFileIdsBySection: {},
        viewedFileIdsBySection: {},
      },
    }).selectRepository;
    return null;
  }

  try {
    act(() => root.render(<Consumer />));
    const originalRevision = fixture.previewRevisions.get(fixture.workspaceCwd);
    act(() => selectRepository(fixture.workspaceCwd));
    expect(fixture.clearSection).not.toHaveBeenCalled();

    act(() => selectRepository(fixture.childCwd));
    const childRevision = fixture.previewRevisions.get(fixture.childCwd);
    expect(childRevision).toBeDefined();

    fixture.childInsertions += 1;
    act(() => root.render(<Consumer />));
    expect(fixture.previewRevisions.get(fixture.childCwd)).not.toBe(childRevision);
    expect(fixture.previewRevisions.get(fixture.workspaceCwd)).toBe(originalRevision);
  } finally {
    act(() => root.unmount());
  }
});
