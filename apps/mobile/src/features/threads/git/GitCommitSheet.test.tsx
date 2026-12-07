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
  result: null as object | null,
  pressables: [] as PressProps[],
  buttons: [] as PressProps[],
  inputs: [] as InputProps[],
  ran: [] as object[],
  createdBranch: undefined as string | undefined,
  waitBeforeProgress: null as Promise<void> | null,
}));

vi.mock("react-native", () => ({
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
  AppText: () => null,
  AppTextInput: (props: InputProps) => {
    state.inputs.push(props);
    return null;
  },
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: (props: PressProps) => {
    state.buttons.push(props);
    return null;
  },
}));
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      refName: state.refName,
      isDefaultRef: false,
      workingTree: {
        files: [...state.files],
      },
    },
  }),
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
vi.mock("../../../state/vcs", () => ({ vcsEnvironment: { status: () => null } }));

import { GitCommitSheet } from "./GitCommitSheet";

function openSheet() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  const render = () => {
    state.pressables = [];
    state.buttons = [];
    state.inputs = [];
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
      filePaths: ["include.ts"],
    },
    {
      action: "commit",
      featureBranch: false,
      commitMessage: "fix: preserve commit message",
      filePaths: ["include.ts"],
    },
  ]);

  const afterSuccess = openSheet();
  expect(afterSuccess.isIncluded("later.ts")).toBe(true);
  expect(afterSuccess.message()).toBe("");
  afterSuccess.close();
});
