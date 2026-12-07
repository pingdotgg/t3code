import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { m, type MessageResolver } from "../../i18n/messages";
import { resolveNewTaskWorkspaceLabel } from "./new-task-context-presentation";

export function buildDraftCheckoutMenuItems(
  input: {
    readonly canChooseWorkspace: boolean;
    readonly workspaceMode: "local" | "worktree";
    readonly worktreePath: string | null;
    readonly disabled: boolean;
    readonly onSelectWorkspaceMode: (mode: "local" | "worktree") => void;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<AppBarMenuItem> {
  if (!input.canChooseWorkspace) {
    return [];
  }

  return [
    {
      id: "draft-workspace-mode",
      inline: true,
      items: [
        {
          id: "draft-workspace-local",
          title: resolveNewTaskWorkspaceLabel(
            { workspaceMode: "local", worktreePath: input.worktreePath },
            resolve,
          ),
          icon: "folder",
          selected: input.workspaceMode === "local",
          disabled: input.disabled,
          onPress: () => input.onSelectWorkspaceMode("local"),
        },
        {
          id: "draft-workspace-worktree",
          title: resolveNewTaskWorkspaceLabel(
            { workspaceMode: "worktree", worktreePath: null },
            resolve,
          ),
          icon: "arrow.triangle.branch",
          selected: input.workspaceMode === "worktree",
          disabled: input.disabled,
          onPress: () => input.onSelectWorkspaceMode("worktree"),
        },
      ],
    },
  ];
}
