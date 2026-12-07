import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ExternalLinkIcon, XIcon } from "lucide-react";

import { type DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { ComposerHandleContext } from "../../composerHandleContext";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { useAllEnvironmentShellsBootstrapped, useQuietThreadShell } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import ChatView from "../ChatView";
import { BackgroundThreadContext } from "../chat/backgroundThread";
import { Button } from "../ui/button";
import { type KanbanCoordinatorRef, useKanbanStore } from "./kanbanStore";

export const COORDINATOR_TITLE = "Coordinator";

/** The coordinator's standing orders, sent as its first message. */
export const COORDINATOR_INSTRUCTIONS = `You are the Coordinator: my single entry point for work across all my projects in T3 Code. You only orchestrate. Never write code, edit files, or run builds yourself: every piece of work happens in a task thread you launch with T3 Code's MCP tools (use tool_search to find any that are not listed).

Starting a task (such as "work on bug X in ksuite", or any new piece of work):
1. Find the project with t3_project_list, matching on its title. Ask me only if it is ambiguous or missing.
2. Number it: call t3_thread_list with allProjects: true (follow cursor through every page), read every title of the form "[T<n>] ...", and take the highest n plus one, or 0 when there is none.
3. Launch it at once, without asking for confirmation: t3_thread_launch with that projectId, title "[T<n>] <short summary>", message holding the full task in my words plus any context I gave, and workspaceStrategy {type: "worktree", baseRef: the project's default remote branch such as "origin/main", startFromOrigin: true}. Every task gets its own new worktree unless I say otherwise.
4. Never pass modelSelection unless I name a model, and never choose a Claude model.

Following up ("on T3, do X", or a description that matches an existing task): find its thread by the [T<n>] title (t3_thread_list with allProjects: true, or t3_thread_search), then t3_thread_send with mode "auto" and my request.

Status ("where is T2?", "what is running?"): read the threads concerned with t3_thread_read and summarize their state, what was done, and what waits on me.

After every launch or follow-up, reply with a short summary: task number, project, thread (its link verbatim), and what was asked. Do not wait for task threads to finish unless I ask. Reply in the language I write in.

Reply now with one line saying you are ready.`;

export function coordinatorThreadRef(coordinator: KanbanCoordinatorRef): ScopedThreadRef {
  return scopeThreadRef(
    coordinator.environmentId as EnvironmentId,
    coordinator.threadId as ThreadId,
  );
}

/**
 * The kanban's Coordinator button. A live coordinator thread opens in the panel (renamed and pinned
 * the first time); otherwise its draft opens in the main view, created with the standing orders,
 * for the user to pick a model and send.
 */
export function useCoordinatorLauncher() {
  const navigate = useNavigate();
  const coordinator = useKanbanStore((state) => state.coordinator);
  const setCoordinator = useKanbanStore((state) => state.setCoordinator);
  const threadRef = coordinator === null ? null : coordinatorThreadRef(coordinator);
  const shell = useQuietThreadShell(threadRef);
  const live = shell !== null && shell.archivedAt === null && shell.deletedAt === null;
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { scratchEnvironmentId, openScratchProject } = useScratchProject();
  const handleNewThread = useNewThreadHandler();
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const pin = useOrchestrationCommand(threadEnvironment.pin, { reportFailure: false });

  const open = async (): Promise<"panel" | "draft" | null> => {
    if (live && threadRef !== null) {
      const input = { threadId: threadRef.threadId };
      if (shell.title !== COORDINATOR_TITLE) {
        void updateMetadata({
          environmentId: threadRef.environmentId,
          input: { ...input, title: COORDINATOR_TITLE },
        });
      }
      if (shell.pinnedAt === null) void pin({ environmentId: threadRef.environmentId, input });
      return "panel";
    }
    const draftId = coordinator?.draftId ?? null;
    if (
      draftId !== null &&
      useComposerDraftStore.getState().getDraftSession(draftId as DraftId) !== null
    ) {
      void navigate({ to: "/draft/$draftId", params: { draftId } });
      return "draft";
    }
    // Until the shells load, a live coordinator would look gone and get replaced.
    if (!bootstrapped) return null;
    const environmentId = scratchEnvironmentId(primaryEnvironmentId);
    if (environmentId === null) return null;
    const project = await openScratchProject(environmentId);
    if (project === null) return null;
    const opened = await handleNewThread(scopeProjectRef(project.environmentId, project.id), {
      prompt: COORDINATOR_INSTRUCTIONS,
    });
    if (opened === null) return null;
    setCoordinator({
      environmentId: project.environmentId,
      threadId: opened.threadId,
      draftId: opened.draftId,
    });
    return "draft";
  };

  return {
    open,
    threadRef: live ? threadRef : null,
    hiddenThreadKey: threadRef === null ? null : scopedThreadKey(threadRef),
  };
}

/** The coordinator thread beside the board, as a side chat shows in a thread's panel. */
export function CoordinatorPane(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const { threadRef } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const openInMainView = () =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  // The board has no diff panel or terminal of its own, so those open the thread itself.
  const hostPanel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: openInMainView,
    runShellCommand: openInMainView,
  };
  return (
    <aside
      aria-label={gt`Coordinator`}
      className="flex w-[420px] shrink-0 flex-col border-s bg-background"
    >
      <header className="flex h-9 shrink-0 items-center gap-1 border-b pe-1 ps-3">
        <h2 className="min-w-0 flex-1 truncate text-xs font-medium">
          <T>Coordinator</T>
        </h2>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={gt`Open in main view`}
          onClick={openInMainView}
        >
          <ExternalLinkIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={gt`Close coordinator`}
          onClick={props.onClose}
        >
          <XIcon />
        </Button>
      </header>
      <div data-side-chat-pane={threadRef.threadId} className="flex min-h-0 flex-1 flex-col">
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <ChatView
              environmentId={threadRef.environmentId}
              threadId={threadRef.threadId}
              routeKind="server"
              embedded={hostPanel}
            />
          </ComposerHandleContext>
        </BackgroundThreadContext>
      </div>
    </aside>
  );
}
