import {
  FileCode2Icon,
  FolderTreeIcon,
  GitBranchIcon,
  GitCompareArrowsIcon,
  MessageSquarePlusIcon,
  TerminalSquareIcon,
} from "lucide-react";

import { cn } from "../lib/utils";
import {
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
  isElectron,
  type WorktreeWorkspace,
} from "./t3Adapter";
import { useWorkspaceDockController } from "./WorkspaceDockLayout";

export function WorkspaceHeader({
  workspace,
}: {
  workspace: WorktreeWorkspace | null;
}) {
  const dock = useWorkspaceDockController();

  if (!workspace) {
    return null;
  }

  return (
    <header
      className={cn(
        "relative z-30 flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 border-b border-border/60 bg-background/95 px-3 backdrop-blur select-none",
        isElectron && "drag-region wco:pr-(--workspace-native-controls-inset)",
        COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
      )}
    >
      {/* Left: Workspace breadcrumb */}
      <div
        data-drag-region-clipped-no-drag=""
        className="flex shrink-0 items-center gap-1.5"
      >
        <span className="max-w-32 truncate text-xs text-muted-foreground">
          {workspace.projectName}
        </span>
        <span className="text-muted-foreground/40">/</span>
        <span
          className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-muted/50 px-2 py-0.5 text-xs font-medium text-foreground"
          title={workspace.worktreePath ?? workspace.projectCwd}
        >
          <GitBranchIcon
            className={cn(
              "size-3",
              workspace.kind === "worktree"
                ? "text-emerald-500"
                : "text-muted-foreground",
            )}
          />
          <span className="max-w-40 truncate">{workspace.label}</span>
        </span>
      </div>

      <div className="h-4 w-px shrink-0 bg-border/60" />

      {/* Quick-add buttons for spawning any tab type into the workspace */}
      {dock && (
        <div
          data-drag-region-clipped-no-drag=""
          className="flex shrink-0 items-center gap-1"
        >
          <button
            type="button"
            onClick={() => dock.openTab("agent")}
            title="New Agent Chat tab"
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            <MessageSquarePlusIcon className="size-3.5" />
            <span>Agent</span>
          </button>
          <button
            type="button"
            onClick={() => dock.openTab("terminal")}
            title="New Terminal tab (independent PTY)"
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            <TerminalSquareIcon className="size-3.5 text-emerald-500" />
            <span>Terminal</span>
          </button>
          <button
            type="button"
            onClick={() => dock.openTab("diff")}
            title="Open Diff tab"
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            <GitCompareArrowsIcon className="size-3.5 text-sky-500" />
            <span>Diff</span>
          </button>
          <button
            type="button"
            onClick={() => dock.openTab("files")}
            title="Open Files explorer tab"
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            <FolderTreeIcon className="size-3.5 text-amber-500" />
            <span>Files</span>
          </button>
          <button
            type="button"
            onClick={() => dock.openTab("preview")}
            title="Open Preview tab"
            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition hover:bg-accent hover:text-foreground"
          >
            <FileCode2Icon className="size-3.5 text-violet-500" />
            <span>Preview</span>
          </button>
        </div>
      )}

      {/* Drag spacer so Electron titlebar stays draggable on empty space */}
      <div className="min-w-4 flex-1" />
    </header>
  );
}
