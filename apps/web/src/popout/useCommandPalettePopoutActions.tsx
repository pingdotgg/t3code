import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { ArrowDownLeftIcon, GitBranchIcon, PanelBottomIcon, PanelRightIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import {
  activeGitTargetsAtom,
  openGitHistoryWindow,
  type HistoryTarget,
} from "~/components/git-history/windows";
import { isElectron } from "~/env";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { vcsEnvironment } from "~/state/vcs";

import { selectPopoutWindowEntry, usePopoutStore } from "./popoutStore";
import { dockBackPopoutWindow, openPopoutWindow } from "./popoutWindows";

const nullConfigAtom = Atom.make(null).pipe(Atom.keepAlive);

function useResolvedGitPaletteTarget(ref: ScopedThreadRef | null): HistoryTarget | null {
  const published = useAtomValue(activeGitTargetsAtom);
  const shell = useQuietThreadShell(ref);
  const project = useProject(
    ref && shell ? scopeProjectRef(ref.environmentId, shell.projectId) : null,
  );
  const { canReadFiles } = useFilesystemReadAccess(ref?.environmentId ?? null);
  const config = useAtomValue(
    ref ? serverEnvironment.configValueAtom(ref.environmentId) : nullConfigAtom,
  );
  const cwd = shell?.worktreePath ?? project?.workspaceRoot ?? null;
  const status = useEnvironmentQuery(
    isElectron && published === null && ref && cwd && canReadFiles
      ? vcsEnvironment.status({
          environmentId: ref.environmentId,
          input: { cwd, includeRemote: false },
        })
      : null,
  );
  if (!isElectron) return null;
  if (published !== null) return published[0] ?? null;
  if (!ref || !shell || !project || !cwd || !canReadFiles || config == null) return null;
  if (isScratchProject(project, config.scratchWorkspaceRoot ?? null)) return null;
  if (!status.data?.isRepo) return null;
  return {
    environmentId: ref.environmentId,
    cwd,
    name: project.title,
  };
}

export function useCommandPalettePopoutActions(input: {
  readonly panelRef: ScopedThreadRef | null;
  readonly threadRef: ScopedThreadRef | null;
}): CommandPaletteActionItem[] {
  const { panelRef, threadRef } = input;
  const gt = useGT();
  const rightPanelOpen = usePopoutStore(
    (state) => selectPopoutWindowEntry(state, "right-panel").open,
  );
  const terminalOpen = usePopoutStore(
    (state) => selectPopoutWindowEntry(state, "terminal-drawer").open,
  );
  const gitTarget = useResolvedGitPaletteTarget(threadRef ?? panelRef);
  if (!isElectron) return [];

  const items: CommandPaletteActionItem[] = [];
  if (gitTarget) {
    items.push({
      kind: "action",
      value: "action:open-git-window",
      searchTerms: ["git", "history", "log", "changes", "branches", "diff", "commit", "window"],
      title: gt("Open Git Window"),
      icon: <GitBranchIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "git.toggleWindow",
      run: async () => {
        openGitHistoryWindow(gitTarget);
      },
    });
  }

  if (rightPanelOpen) {
    items.push({
      kind: "action",
      value: "action:dock-right-panel",
      searchTerms: ["dock", "right panel", "window", "inline", "popout", "return"],
      title: gt("Dock right panel to main window"),
      icon: <ArrowDownLeftIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "rightPanel.togglePopout",
      run: async () => {
        dockBackPopoutWindow("right-panel");
      },
    });
  } else if (panelRef !== null) {
    items.push({
      kind: "action",
      value: "action:popout-right-panel",
      searchTerms: ["pop out", "popout", "right panel", "window", "detach", "standalone"],
      title: gt("Pop out right panel to new window"),
      icon: <PanelRightIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "rightPanel.togglePopout",
      run: async () => {
        openPopoutWindow("right-panel", panelRef);
      },
    });
  }

  if (terminalOpen) {
    items.push({
      kind: "action",
      value: "action:dock-terminal-drawer",
      searchTerms: ["dock", "terminal", "drawer", "window", "inline", "popout", "return"],
      title: gt("Dock terminal drawer to main window"),
      icon: <ArrowDownLeftIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "terminal.togglePopout",
      run: async () => {
        dockBackPopoutWindow("terminal-drawer");
      },
    });
  } else if (threadRef !== null) {
    items.push({
      kind: "action",
      value: "action:popout-terminal-drawer",
      searchTerms: ["pop out", "popout", "terminal", "drawer", "window", "detach", "standalone"],
      title: gt("Pop out terminal drawer to new window"),
      icon: <PanelBottomIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "terminal.togglePopout",
      run: async () => {
        openPopoutWindow("terminal-drawer", threadRef);
      },
    });
  }

  return items;
}
