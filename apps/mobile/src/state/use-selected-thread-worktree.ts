import { threadWorkingDirectory } from "@t3tools/client-runtime/thread-working-directory";

import { useSelectedThreadWorktreePath, useThreadWorkingDirectory } from "./use-thread-detail";
import { useThreadSelection } from "./use-thread-selection";
import { resolvePreferredThreadWorktreePath } from "../features/terminal/terminalLaunchContext";

export function useSelectedThreadWorktree() {
  const { selectedThread, selectedThreadProject } = useThreadSelection();
  const detailWorktreePath = useSelectedThreadWorktreePath();

  const selectedThreadWorktreePath = resolvePreferredThreadWorktreePath({
    threadShellWorktreePath: selectedThread?.worktreePath ?? null,
    threadDetailWorktreePath: detailWorktreePath,
  });

  return {
    selectedThreadWorktreePath,
    selectedThreadCwd: selectedThreadWorktreePath ?? selectedThreadProject?.workspaceRoot ?? null,
  };
}

/** Where the thread works in that checkout: its skills, scripts and relative paths start here. */
export function useSelectedThreadWorkingDirectory(): string | null {
  const { selectedThread, selectedThreadProject, selectedThreadDetailRef } = useThreadSelection();
  const detailWorkingDirectory = useThreadWorkingDirectory(selectedThreadDetailRef);
  return (
    detailWorkingDirectory ??
    threadWorkingDirectory(selectedThread, selectedThreadProject?.workspaceRoot ?? null)
  );
}
