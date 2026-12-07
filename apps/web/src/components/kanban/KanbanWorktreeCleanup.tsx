import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { T, useMessages, msg } from "gt-react";
import { useState } from "react";

import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { terminalEnvironment } from "../../state/terminal";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { useKanbanStore } from "./kanbanStore";

/**
 * Once a card is archived or its merge request merged, offers to stop the thread's terminals and
 * remove its worktree. Never on its own: the user picks Clean up or Keep, and either ends the ask.
 */
export function WorktreeCleanupBanner(props: { readonly thread: EnvironmentThreadShell }) {
  const { thread } = props;
  const m = useMessages();
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const settled = useKanbanStore((state) =>
    thread.worktreePath === null ? true : state.settledWorktrees[thread.worktreePath] === true,
  );
  const settleWorktree = useKanbanStore((state) => state.settleWorktree);
  const closeTerminals = useAtomCommand(terminalEnvironment.close, { reportFailure: false });
  const removeWorktree = useAtomCommand(vcsEnvironment.removeWorktree, { reportFailure: false });
  const [busy, setBusy] = useState(false);

  const worktreePath = thread.worktreePath;
  const project = projects.find(
    (candidate) =>
      candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
  );
  const shared = threads.some(
    (other) =>
      other.id !== thread.id &&
      other.environmentId === thread.environmentId &&
      other.worktreePath === worktreePath,
  );
  if (worktreePath === null || settled || shared || project === undefined) return null;

  const cleanUp = async () => {
    setBusy(true);
    await closeTerminals({
      environmentId: thread.environmentId,
      input: { threadId: thread.id },
    });
    const removed = await removeWorktree({
      environmentId: thread.environmentId,
      input: { cwd: project.workspaceRoot, path: worktreePath, force: true },
    });
    setBusy(false);
    if (removed._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not remove the worktree")),
        description:
          thrownErrorMessage(squashAtomCommandFailure(removed), m) ?? m(msg("An error occurred.")),
      });
      return;
    }
    settleWorktree(worktreePath);
  };

  return (
    // The card opens its details on click; the banner's buttons must not.
    <div
      className="flex flex-col gap-1.5 rounded-sm border border-dashed px-2 py-1.5 text-xs text-muted-foreground"
      onClick={(event) => event.stopPropagation()}
    >
      <T>Its worktree and terminals are still there.</T>
      <span className="flex gap-1">
        <Button size="xs" variant="outline" disabled={busy} onClick={() => void cleanUp()}>
          {busy ? <Spinner /> : null}
          <T>Clean up</T>
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy}
          onClick={() => settleWorktree(worktreePath)}
        >
          <T>Keep</T>
        </Button>
      </span>
    </div>
  );
}
