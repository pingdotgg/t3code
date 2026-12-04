import type {
  GitActionRequestInput,
  RunVcsStackedActionInput,
} from "@t3tools/client-runtime/state/vcs";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type PressProps = {
  label?: string;
  accessibilityLabel?: string;
  accessibilityState?: { checked?: boolean };
  disabled?: boolean;
  onPress: () => void;
};
type InputProps = {
  value?: string;
  onChangeText?: (text: string) => void;
};
const state = vi.hoisted(() => ({
  refName: "main" as string | null,
  cwd: "/repo",
  files: [
    { path: "include.ts", insertions: 1, deletions: 0 },
    { path: "later.ts", insertions: 1, deletions: 0 },
  ],
  slimStatus: undefined as
    | {
        readonly data: unknown;
        readonly error?: string | null;
        readonly isPending?: boolean;
        readonly refresh?: () => void;
      }
    | undefined,
  fullStatus: undefined as
    | {
        readonly data: unknown;
        readonly error?: string | null;
        readonly isPending?: boolean;
        readonly refresh?: () => void;
      }
    | undefined,
  result: null as object | null,
  pressables: [] as PressProps[],
  buttons: [] as PressProps[],
  inputs: [] as InputProps[],
  texts: [] as Array<{ readonly accessibilityRole?: string; readonly children?: ReactNode }>,
  ran: [] as object[],
  createdBranch: undefined as string | undefined,
  waitBeforeProgress: null as Promise<void> | null,
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  View: ({ children }: { children: ReactNode }) => children,
  Pressable: (props: PressProps & { children: ReactNode }) => {
    state.pressables.push(props);
    return null;
  },
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: () => {} }) }));
vi.mock("../../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../../components/ui/FitSheet", () => ({
  FitSheet: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: (props: { readonly accessibilityRole?: string; readonly children?: ReactNode }) => {
    state.texts.push(props);
    return <span role={props.accessibilityRole}>{props.children}</span>;
  },
  AppTextInput: (props: InputProps) => {
    state.inputs.push(props);
    return null;
  },
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: (props: PressProps & { readonly disabled?: boolean }) => {
    state.buttons.push(props);
    return null;
  },
}));
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: (target: {
    readonly input?: { readonly omitWorkingTreeFiles?: boolean };
  }) => {
    if (target?.input?.omitWorkingTreeFiles === false && state.fullStatus !== undefined) {
      return {
        error: null,
        isPending: false,
        refresh: () => {},
        ...state.fullStatus,
      };
    }
    if (target?.input?.omitWorkingTreeFiles !== false && state.slimStatus !== undefined) {
      return {
        error: null,
        isPending: false,
        refresh: () => {},
        ...state.slimStatus,
      };
    }
    return {
      data: {
        refName: state.refName,
        isDefaultRef: false,
        workingTree: {
          files: [...state.files],
        },
      },
      error: null,
      isPending: false,
      refresh: () => {},
    };
  },
}));
vi.mock("../../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({ selectedThread: { environmentId: "environment" } }),
}));
vi.mock("../../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: state.cwd }),
}));
vi.mock("../../../state/use-selected-thread-git-state", () => ({
  useSelectedThreadGitState: () => ({ gitOperationLabel: null }),
}));
vi.mock("../../../state/use-selected-thread-git-actions", () => ({
  useSelectedThreadGitActions: () => ({
    canWriteSourceControl: true,
    canCreateFeatureBranch: true,
    onRunSelectedThreadGitAction: async ({
      onProgress,
      ...input
    }: GitActionRequestInput & Pick<RunVcsStackedActionInput, "onProgress">) => {
      state.ran.push(input);
      if (state.waitBeforeProgress) await state.waitBeforeProgress;
      if (state.createdBranch) {
        onProgress?.({
          actionId: "commit",
          cwd: state.cwd,
          action: "commit",
          kind: "action_failed",
          phase: "commit",
          message: "Commit rejected",
          createdBranch: state.createdBranch,
        });
      }
      return state.result;
    },
  }),
}));
vi.mock("../../../state/vcs", () => ({
  vcsEnvironment: { status: (target: unknown) => target },
}));

import { GitCommitSheet } from "./GitCommitSheet";

function openSheet() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () => {
    state.pressables = [];
    state.buttons = [];
    state.inputs = [];
    state.texts = [];
    root.render(
      <GitCommitSheet route={{ params: { environmentId: "environment", threadId: "thread" } }} />,
    );
  };
  act(render);
  const row = (path: string) => state.pressables.findLast((p) => p.accessibilityLabel === path)!;
  const toggleAllButton = () =>
    state.buttons.findLast((b) => b.label === "Select all" || b.label === "Deselect all");
  return {
    isIncluded: (path: string) => row(path).accessibilityState?.checked,
    toggle: (path: string) => act(() => row(path).onPress()),
    toggleAllLabel: () => toggleAllButton()?.label,
    toggleAll: () => act(() => toggleAllButton()!.onPress()),
    message: () => state.inputs.at(-1)?.value,
    setMessage: (text: string) => act(() => state.inputs.at(-1)?.onChangeText?.(text)),
    refresh: () => act(render),
    textContent: () => container.textContent ?? "",
    // The sheet closes on submit, so it unmounts once the commit settles.
    commit: async (label = "Commit changes") => {
      await act(async () => state.buttons.findLast((b) => b.label === label)!.onPress());
      act(() => root.unmount());
    },
    close: () => act(() => root.unmount()),
  };
}

it("keeps excluded files and commit message after a failed commit until a commit succeeds", async () => {
  state.refName = "main";
  state.result = null;
  state.ran = [];

  const first = openSheet();
  first.toggle("later.ts");
  first.setMessage("  fix: preserve commit message  ");
  await first.commit();

  const retry = openSheet();
  expect(retry.isIncluded("later.ts")).toBe(false);
  expect(retry.isIncluded("include.ts")).toBe(true);
  expect(retry.message()).toBe("  fix: preserve commit message  ");
  state.result = { commit: { status: "created" } };
  await retry.commit();
  expect(state.ran).toEqual([
    {
      action: "commit",
      featureBranch: false,
      commitMessage: "fix: preserve commit message",
      expectedBranch: "main",
      filePaths: ["include.ts"],
    },
    {
      action: "commit",
      featureBranch: false,
      commitMessage: "fix: preserve commit message",
      expectedBranch: "main",
      filePaths: ["include.ts"],
    },
  ]);

  const afterSuccess = openSheet();
  expect(afterSuccess.isIncluded("later.ts")).toBe(true);
  expect(afterSuccess.message()).toBe("");
  afterSuccess.close();
});

it("resets excluded files when moving from detached HEAD to a named branch", async () => {
  state.refName = null;
  state.result = null;
  state.ran = [];

  const detached = openSheet();
  detached.toggle("later.ts");
  await detached.commit();

  const retryDetached = openSheet();
  expect(retryDetached.isIncluded("later.ts")).toBe(false);
  expect(retryDetached.isIncluded("include.ts")).toBe(true);
  retryDetached.close();

  state.refName = "feature";
  const onBranch = openSheet();
  expect(onBranch.isIncluded("include.ts")).toBe(true);
  expect(onBranch.isIncluded("later.ts")).toBe(true);

  state.result = { commit: { status: "created" } };
  await onBranch.commit();
  expect(state.ran).toEqual([
    { action: "commit", featureBranch: false, filePaths: ["include.ts"] },
    { action: "commit", featureBranch: false, expectedBranch: "feature" },
  ]);
});

it.each(["before reopening", "after reopening"])(
  "keeps retry exclusions when new branch status arrives %s",
  async (arrival) => {
    state.cwd = `/repo/${arrival}`;
    state.refName = "main";
    state.result = null;
    state.ran = [];
    state.createdBranch = "feature/retry";

    const first = openSheet();
    first.toggle("later.ts");
    await first.commit("Commit on a new branch");
    state.createdBranch = undefined;

    if (arrival === "before reopening") state.refName = "feature/retry";
    const retry = openSheet();
    expect(retry.isIncluded("later.ts")).toBe(false);
    state.refName = "feature/retry";
    retry.refresh();
    expect(retry.isIncluded("later.ts")).toBe(false);
    state.result = { commit: { status: "created" } };
    await retry.commit();
    expect(state.ran).toEqual([
      {
        action: "commit",
        featureBranch: true,
        expectedBranch: "main",
        filePaths: ["include.ts"],
      },
      {
        action: "commit",
        featureBranch: false,
        expectedBranch: "feature/retry",
        filePaths: ["include.ts"],
      },
    ]);
  },
);

it.each([
  { checkedOut: "feature/retry", includedAfterFailure: false },
  { checkedOut: "feature/other", includedAfterFailure: true },
])("reconciles an open retry sheet when the action settles on $checkedOut", async (scenario) => {
  state.cwd = `/repo/pending/${scenario.checkedOut}`;
  state.refName = "main";
  state.result = null;
  state.ran = [];
  state.createdBranch = "feature/retry";
  const failure = Promise.withResolvers<void>();
  state.waitBeforeProgress = failure.promise;

  const first = openSheet();
  first.toggle("later.ts");
  await first.commit("Commit on a new branch");

  const retry = openSheet();
  state.refName = scenario.checkedOut;
  retry.refresh();
  const includedWhileRunning = retry.isIncluded("later.ts");
  await act(async () => failure.resolve());
  state.waitBeforeProgress = null;
  state.createdBranch = undefined;

  expect(includedWhileRunning).toBe(false);
  expect(retry.isIncluded("later.ts")).toBe(scenario.includedAfterFailure);
  state.result = { commit: { status: "created" } };
  await retry.commit();
  expect(state.ran.at(-1)).toEqual({
    action: "commit",
    featureBranch: false,
    expectedBranch: scenario.checkedOut,
    ...(scenario.includedAfterFailure ? {} : { filePaths: ["include.ts"] }),
  });
});

it("clears inherited exclusions and message on success with stale branch status", async () => {
  state.cwd = "/repo/pending/success";
  state.refName = "main";
  state.result = { commit: { status: "created" } };
  state.createdBranch = undefined;
  const success = Promise.withResolvers<void>();
  state.waitBeforeProgress = success.promise;

  const first = openSheet();
  first.toggle("later.ts");
  first.setMessage("fix: stale branch commit");
  await first.commit("Commit on a new branch");

  const reopened = openSheet();
  expect(reopened.isIncluded("later.ts")).toBe(false);
  expect(reopened.message()).toBe("fix: stale branch commit");
  await act(async () => success.resolve());
  state.waitBeforeProgress = null;

  expect(reopened.isIncluded("later.ts")).toBe(true);
  expect(reopened.message()).toBe("");
  reopened.close();
});

it("treats remaining files as all selected when an excluded file disappears", async () => {
  const initialFiles = state.files;
  state.cwd = "/repo/stale-excluded";
  state.refName = "main";
  state.result = { commit: { status: "created" } };
  state.ran = [];
  state.createdBranch = undefined;
  state.waitBeforeProgress = null;

  const sheet = openSheet();
  try {
    sheet.toggle("later.ts");
    state.files = initialFiles.slice(0, 1);
    sheet.refresh();

    expect(sheet.toggleAllLabel()).toBe("Deselect all");
    sheet.toggleAll();
    state.files = initialFiles;
    sheet.refresh();
    expect(sheet.isIncluded("later.ts")).toBe(false);
    expect(sheet.isIncluded("include.ts")).toBe(false);

    sheet.toggle("include.ts");
    state.files = initialFiles.slice(0, 1);
    sheet.refresh();
    await sheet.commit();
    expect(state.ran).toEqual([
      {
        action: "commit",
        featureBranch: false,
        expectedBranch: "main",
        filePaths: ["include.ts"],
      },
    ]);
  } finally {
    state.files = initialFiles;
  }
});

it("shows full-file subscription errors with retry for initial and refresh failures without exposing stale files", () => {
  const retry = vi.fn();
  state.cwd = "/repo/full-file-error";
  state.slimStatus = {
    data: {
      refName: "feature/test",
      isDefaultRef: false,
      workingTree: {
        files: [],
        filesOmitted: true,
        fileCount: 3,
      },
    },
    error: null,
    isPending: false,
  };
  const retainedFullStatus = {
    refName: "feature/test",
    isDefaultRef: false,
    workingTree: {
      files: [{ path: "stale.ts", insertions: 2, deletions: 0 }],
    },
  };
  state.fullStatus = {
    data: null,
    error: "Failed to read working tree files.",
    isPending: false,
    refresh: retry,
  };

  const sheet = openSheet();
  try {
    expect(state.texts.find((t) => t.accessibilityRole === "alert")?.children).toBe(
      "Failed to read working tree files.",
    );
    expect(sheet.textContent()).not.toContain("No changed files to commit.");
    const retryButton = state.buttons.find((b) => b.label === "Try again");
    expect(retryButton).toBeDefined();
    act(() => retryButton!.onPress());
    expect(retry).toHaveBeenCalledOnce();

    // Initial retry succeeds and loads full files.
    state.fullStatus = {
      data: retainedFullStatus,
      error: null,
      isPending: false,
      refresh: retry,
    };
    sheet.refresh();
    expect(state.texts.find((t) => t.accessibilityRole === "alert")).toBeUndefined();
    expect(state.pressables.some((p) => p.accessibilityLabel === "stale.ts")).toBe(true);
    expect(state.buttons.find((b) => b.label === "Commit changes")?.disabled).toBe(false);
    expect(state.buttons.find((b) => b.label === "Commit on a new branch")?.disabled).toBe(false);

    // Subsequent refresh failure with retained full-file data surfaces the error and disables stale commits.
    state.fullStatus = {
      data: retainedFullStatus,
      error: "Failed to refresh working tree files.",
      isPending: false,
      refresh: retry,
    };
    sheet.refresh();
    expect(state.texts.find((t) => t.accessibilityRole === "alert")?.children).toBe(
      "Failed to refresh working tree files.",
    );
    expect(state.pressables.some((p) => p.accessibilityLabel === "stale.ts")).toBe(false);
    expect(state.buttons.find((b) => b.label === "Deselect all")).toBeUndefined();
    expect(sheet.textContent()).not.toContain("selected");
    expect(state.buttons.find((b) => b.label === "Commit changes")?.disabled).toBe(true);
    expect(state.buttons.find((b) => b.label === "Commit on a new branch")?.disabled).toBe(true);
    const refreshRetryButton = state.buttons.find((b) => b.label === "Try again");
    expect(refreshRetryButton).toBeDefined();
    act(() => refreshRetryButton!.onPress());
    expect(retry).toHaveBeenCalledTimes(2);

    // While the retry is in flight, stale retained files stay hidden and uncommittable.
    state.fullStatus = {
      data: retainedFullStatus,
      error: "Failed to refresh working tree files.",
      isPending: true,
      refresh: retry,
    };
    sheet.refresh();
    expect(state.texts.find((t) => t.accessibilityRole === "alert")).toBeUndefined();
    expect(state.pressables.some((p) => p.accessibilityLabel === "stale.ts")).toBe(false);
    expect(state.buttons.find((b) => b.label === "Commit changes")?.disabled).toBe(true);
    expect(state.buttons.find((b) => b.label === "Commit on a new branch")?.disabled).toBe(true);

    // Settling cleanly restores the current working tree view.
    state.fullStatus = {
      data: {
        refName: "feature/test",
        isDefaultRef: false,
        workingTree: {
          files: [],
        },
      },
      error: null,
      isPending: false,
      refresh: retry,
    };
    sheet.refresh();
    expect(state.texts.find((t) => t.accessibilityRole === "alert")).toBeUndefined();
    expect(state.buttons.find((b) => b.label === "Try again")).toBeUndefined();
    expect(sheet.textContent()).toContain("No changed files to commit.");
  } finally {
    sheet.close();
    state.slimStatus = undefined;
    state.fullStatus = undefined;
  }
});

it("passes expectedBranch from the full-file snapshot even when slim status advances to another branch", async () => {
  state.cwd = "/repo/snapshot-expected-branch";
  state.result = { commit: { status: "created" } };
  state.ran = [];
  state.slimStatus = {
    data: {
      refName: "feature/next",
      isDefaultRef: false,
      workingTree: {
        files: [],
        filesOmitted: true,
        fileCount: 1,
      },
    },
  };
  state.fullStatus = {
    data: {
      refName: "main",
      isDefaultRef: true,
      workingTree: {
        files: [{ path: "keep.ts", insertions: 1, deletions: 0 }],
      },
    },
  };

  const sheet = openSheet();
  try {
    await sheet.commit();
    expect(state.ran).toEqual([
      {
        action: "commit",
        featureBranch: false,
        expectedBranch: "main",
      },
    ]);
  } finally {
    state.slimStatus = undefined;
    state.fullStatus = undefined;
  }
});
