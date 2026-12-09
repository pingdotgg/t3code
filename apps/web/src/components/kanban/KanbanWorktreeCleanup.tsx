import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { T, useMessages, msg } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { useThreadActions } from "../../hooks/useThreadActions";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { terminalEnvironment } from "../../state/terminal";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { useKanbanStore } from "./kanbanStore";

const isMerged = (thread: EnvironmentThreadShell) =>
  thread.pullRequests.some((link) => link.snapshot?.state === "merged");

/** The thread's worktree, unless another thread shares it or the user already settled it. */
function useCleanableWorktree(thread: EnvironmentThreadShell) {
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const settled = useKanbanStore((state) =>
    thread.worktreePath === null ? true : state.settledWorktrees[thread.worktreePath] === true,
  );
  const project = projects.find(
    (candidate) =>
      candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
  );
  const shared = threads.some(
    (other) =>
      other.id !== thread.id &&
      other.environmentId === thread.environmentId &&
      other.worktreePath === thread.worktreePath,
  );
  return thread.worktreePath === null || settled || shared || project === undefined
    ? null
    : { worktreePath: thread.worktreePath, workspaceRoot: project.workspaceRoot };
}

/**
 * Stops a thread's terminals (its dev server with them), removes its worktree and, when asked,
 * archives the thread, which takes its card off the board.
 */
function useWorktreeCleanup() {
  const m = useMessages();
  const settleWorktree = useKanbanStore((state) => state.settleWorktree);
  const closeTerminals = useAtomCommand(terminalEnvironment.close, { reportFailure: false });
  const removeWorktree = useAtomCommand(vcsEnvironment.removeWorktree, { reportFailure: false });
  const { archiveThread } = useThreadActions();
  return async (
    thread: EnvironmentThreadShell,
    target: { readonly worktreePath: string; readonly workspaceRoot: string },
    options: { readonly archive: boolean },
  ) => {
    await closeTerminals({
      environmentId: thread.environmentId,
      input: { threadId: thread.id },
    });
    const removed = await removeWorktree({
      environmentId: thread.environmentId,
      input: { cwd: target.workspaceRoot, path: target.worktreePath, force: true },
    });
    if (removed._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not remove the worktree")),
        description:
          thrownErrorMessage(squashAtomCommandFailure(removed), m) ?? m(msg("An error occurred.")),
      });
      return;
    }
    settleWorktree(target.worktreePath);
    if (options.archive) await archiveThread(scopeThreadRef(thread.environmentId, thread.id));
  };
}

/**
 * Once a card is archived or its merge request merged, offers to stop the thread's terminals and
 * remove its worktree. Never on its own: the user picks Clean up or Keep, and either ends the ask.
 */
export function WorktreeCleanupBanner(props: { readonly thread: EnvironmentThreadShell }) {
  const { thread } = props;
  const target = useCleanableWorktree(thread);
  const settleWorktree = useKanbanStore((state) => state.settleWorktree);
  const cleanUp = useWorktreeCleanup();
  const [busy, setBusy] = useState<"clean" | "archive" | null>(null);
  if (target === null) return null;

  const run = async (archive: boolean) => {
    setBusy(archive ? "archive" : "clean");
    await cleanUp(thread, target, { archive });
    setBusy(null);
  };

  return (
    // The card opens its details on click; the banner's buttons must not.
    <div
      className="flex flex-col gap-1.5 rounded-sm border border-dashed px-2 py-1.5 text-xs text-muted-foreground"
      onClick={(event) => event.stopPropagation()}
    >
      <T>Its worktree and terminals are still there.</T>
      <span className="flex flex-wrap gap-1">
        <Button
          size="xs"
          variant="outline"
          disabled={busy !== null}
          onClick={() => void run(false)}
        >
          {busy === "clean" ? <Spinner /> : null}
          <T>Clean up</T>
        </Button>
        {isMerged(thread) && thread.archivedAt === null ? (
          <Button
            size="xs"
            variant="outline"
            disabled={busy !== null}
            onClick={() => void run(true)}
          >
            {busy === "archive" ? <Spinner /> : null}
            <T>Clean up and archive</T>
          </Button>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          disabled={busy !== null}
          onClick={() => settleWorktree(target.worktreePath)}
        >
          <T>Keep</T>
        </Button>
      </span>
    </div>
  );
}

/**
 * When a thread's merge request merges, says so once in a toast and in Activity and offers the
 * cleanup there. Nothing is removed until the user asks.
 */
export function MergedWorktreeCoordinator() {
  const threads = useVisibleThreadShells();
  const announced = useKanbanStore((state) => state.announcedMerges);
  const settled = useKanbanStore((state) => state.settledWorktrees);
  const projects = useProjects();
  const m = useMessages();
  const cleanUp = useWorktreeCleanup();

  const fresh = threads.filter(
    (thread) =>
      thread.worktreePath !== null &&
      isMerged(thread) &&
      announced[thread.worktreePath] !== true &&
      settled[thread.worktreePath] !== true,
  );
  const freshKey = fresh.map((thread) => thread.worktreePath).join("\n");

  const announce = useEffectEvent(() => {
    const store = useKanbanStore.getState();
    const unseen = fresh.filter(
      (thread) =>
        thread.worktreePath !== null &&
        store.announcedMerges[thread.worktreePath] !== true &&
        store.settledWorktrees[thread.worktreePath] !== true,
    );
    if (unseen.length === 0) return;
    store.announceMerges(unseen.flatMap((thread) => thread.worktreePath ?? []));
    for (const thread of unseen) {
      store.recordActivity({
        kind: "merged",
        title: thread.title,
        text: m(msg("Merged. Its worktree and dev server can go.")),
        threadKey: `${thread.environmentId}:${thread.id}`,
      });
    }
    // A first run can find many merged requests at once; past three they wait in Activity.
    for (const thread of unseen.slice(0, 3)) {
      const project = projects.find(
        (candidate) =>
          candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
      );
      if (project === undefined || thread.worktreePath === null) continue;
      const target = { worktreePath: thread.worktreePath, workspaceRoot: project.workspaceRoot };
      const id = toastManager.add({
        type: "success",
        title: m(msg`${{ title: thread.title }} was merged`),
        description: m(msg("Remove its worktree, stop its dev server and archive the thread?")),
        timeout: 0,
        actionProps: {
          children: m(msg("Clean up and archive")),
          onClick: () => {
            toastManager.close(id);
            void cleanUp(thread, target, { archive: true });
          },
        },
      });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- announces merges as the synced thread list reports them
  useEffect(() => {
    if (freshKey.length === 0) return;
    // What was already announced lives in the persisted board; read it before announcing again.
    if (useKanbanStore.persist.hasHydrated()) announce();
    else return useKanbanStore.persist.onFinishHydration(() => announce());
  }, [freshKey]);

  return null;
}
