import { useEffect, type ReactNode } from "react";
import { LayersIcon } from "lucide-react";

import {
  useActiveWorkspaceSelection,
  useIsNativeModalPage,
  useIsSidebarUtilityPage,
  useWorkspaceGroups,
} from "./t3Adapter";
import { setShellUiMode, toggleShellUiMode, useShellUiMode } from "./uiModeStore";
import { WorkspaceDockProvider } from "./WorkspaceDockLayout";
import { WorkspaceStatusBar } from "./WorkspaceStatusBar";

export { useShellUiMode } from "./uiModeStore";
export { WorkspaceSidebar } from "./WorkspaceSidebar";

/**
 * Installs Ctrl+Shift+O (Cmd+Shift+O on macOS) to flip between Workspace Shell
 * and Classic T3 Code UI at any time.
 */
export function useWorkspaceShellShortcut() {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "o"
      ) {
        event.preventDefault();
        toggleShellUiMode();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}

export function WorkspaceMainChrome({ children }: { children: ReactNode }) {
  const isModalPage = useIsNativeModalPage();
  const isUtilityPage = useIsSidebarUtilityPage();
  const groups = useWorkspaceGroups();
  const { activeWorkspace } = useActiveWorkspaceSelection(groups);

  // Pull Requests, Issues, Workflows, and Project pages render natively as full views.
  if (isUtilityPage) {
    return (
      <div className="flex h-dvh min-h-0 min-w-0 flex-1 flex-col overflow-hidden [&_[data-slot=sidebar-inset]]:h-full! [&_[data-slot=sidebar-inset]]:max-h-full! [&_[data-slot=sidebar-inset]]:min-h-0!">
        {children}
      </div>
    );
  }

  return (
    <div className="flex h-dvh min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <WorkspaceDockProvider workspace={activeWorkspace}>
        <WorkspaceStatusBar workspace={activeWorkspace} />
      </WorkspaceDockProvider>
      {/* Settings and Usage render via Base UI DialogPrimitive.Portal into document.body.
          Mounting {children} inside a hidden wrapper lets the modal portal render over the
          live Workspace UI without swapping the background to Classic ThreadRouteView. */}
      {isModalPage ? (
        <div className="hidden" aria-hidden="true">
          {children}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Floating switch shown only when in Classic UI mode so you can jump back to
 * the Orca-style Worktree Workspace UI in one click.
 */
export function ClassicModeWorkspaceToggle() {
  const mode = useShellUiMode();
  if (mode !== "classic") return null;
  return (
    <button
      type="button"
      onClick={() => setShellUiMode("workspace")}
      title="Switch to Worktree Workspace UI (Ctrl+Shift+O)"
      className="fixed right-3 bottom-3 z-50 inline-flex items-center gap-1.5 rounded-full border border-border bg-background/90 px-3 py-1.5 text-xs font-medium text-foreground shadow-md backdrop-blur transition hover:bg-accent"
    >
      <LayersIcon className="size-3.5 text-primary" />
      <span>Workspace UI</span>
    </button>
  );
}
