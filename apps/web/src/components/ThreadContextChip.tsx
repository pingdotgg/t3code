import { useAtomValue } from "@effect/atom-react";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { sideThreadKindOf } from "@t3tools/client-runtime/side-thread";
import type {
  EnvironmentThread,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link, useNavigate } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { MessagesSquareIcon } from "lucide-react";
import { useGT } from "gt-react";

import { useClientSettings } from "~/hooks/useSettings";
import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { useProjectIconFallbacks } from "~/state/projects";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { openSideThread, resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { readThreadShell, useProject } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { environmentThreadDetails, environmentThreadShells } from "~/state/threads";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { ProjectFavicon } from "./ProjectFavicon";
import { ThreadChipHoverCard } from "./ThreadChipHoverCard";
import { ThreadHoverCardPopup } from "./ThreadHoverCard";
import { Tooltip, TooltipTrigger } from "./ui/tooltip";

const selectShellTitle = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.title.trim();
const selectShellProjectId = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.projectId;
const selectShellSideKind = (shell: EnvironmentThreadShell | null) =>
  shell === null ? "unlisted" : sideThreadKindOf(shell);
/** A chip outside a conversation, such as in the composer, loads no thread to compare with. */
const NO_HOST_THREAD_ATOM = Atom.make<EnvironmentThread | null>(null);

/**
 * Whether the chip's thread is a subagent or side chat that can open beside `panelRef`, the thread
 * the chip is in. A thread's own parent, like any other thread, opens only in its place.
 */
function useOpensBeside(threadRef: ScopedThreadRef, panelRef: ScopedThreadRef | null): boolean {
  const { environmentId, threadId } = threadRef;
  const kind = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(threadRef),
    selectShellSideKind,
  );
  const host =
    panelRef?.environmentId === environmentId && panelRef.threadId !== threadId ? panelRef : null;
  // The shell leaves out finished subagents, as host or as target. The host's loaded thread names
  // both its parent and the subagents it started.
  const relation = useAtomValue(
    host === null ? NO_HOST_THREAD_ATOM : environmentThreadDetails.quietThreadAtom(host),
    (thread) => {
      if (thread === null) return null;
      const { projection } = thread;
      if (projection.thread.lineage.parentThreadId === threadId) return "parent";
      return projection.subagents.some((subagent) => subagent.childThreadId === threadId)
        ? "child"
        : null;
    },
  );
  if (host === null || relation === "parent") return false;
  return kind === "unlisted" ? relation === "child" : kind !== null;
}

export function ThreadContextChip(props: {
  record: Pick<ThreadContextRecord, "environmentId" | "threadId" | "title">;
  projectId?: ProjectId | null;
  copyMarkdown?: string;
  unreadable?: boolean;
  /** The thread the chip is in, whose right panel can show a subagent or side chat. */
  panelRef?: ScopedThreadRef | null | undefined;
}) {
  const gt = useGT();
  const { environmentId, threadId } = props.record;
  const threadRef = { environmentId, threadId };
  const shellAtom = environmentThreadShells.quietThreadShellAtom(threadRef);
  const shellTitle = useAtomValue(shellAtom, selectShellTitle);
  const shellProjectId = useAtomValue(shellAtom, selectShellProjectId);
  const lookup = useEnvironmentQuery(
    shellTitle === null && props.projectId === undefined
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId,
          input: { threadIds: [threadId] },
        })
      : null,
  );
  const metadata = lookup.data?.[threadId];
  const projectId = shellProjectId ?? props.projectId ?? metadata?.projectId;
  const project = useProject(projectId ? scopeProjectRef(environmentId, projectId) : null);
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const iconFallbacks = useProjectIconFallbacks(project, groupingSettings);
  const title = shellTitle || metadata?.title.trim() || props.record.title;
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const trigger = useSideThreadTrigger();
  const panelRef = props.panelRef ?? null;
  const beside = useOpensBeside(threadRef, panelRef) && view === window;
  const { onClick: openBeside, ...besideHandlers } = beside
    ? trigger((intent) =>
        openSideThread({
          threadRef,
          panelRef,
          intent,
          navigate: (ref) =>
            void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) }),
        }),
      )
    : {};
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind="thread"
            {...(props.unreadable ? { state: "invalid" as const } : {})}
            render={
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId }}
                {...besideHandlers}
                onClick={(event) => {
                  if (openBeside) {
                    if (event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    openBeside(event);
                    return;
                  }
                  const shell = readThreadShell(threadRef);
                  if (shell?.lineage.sideChat !== true || event.button !== 0) return;
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  // A side chat opens as a tab beside its parent, not as its own page.
                  event.preventDefault();
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(
                      resolveThreadOpenRoute(threadRef, shell, view !== window),
                    ),
                  });
                }}
                draggable={false}
              />
            }
            aria-label={gt`Thread, ${{ title }}`}
            data-markdown-copy={props.copyMarkdown}
            className="no-underline"
          >
            {project ? (
              <ProjectFavicon
                project={project}
                fallbackProjects={iconFallbacks}
                className="size-[1em] self-center"
              />
            ) : (
              <MessagesSquareIcon />
            )}
            <ContextChipLabel dir={textDirection(title)}>{title}</ContextChipLabel>
          </ContextChip>
        }
      />
      <ThreadHoverCardPopup side="top">
        <ThreadChipHoverCard
          threadRef={threadRef}
          title={title}
          project={project}
          iconFallbacks={iconFallbacks}
          unreadable={props.unreadable === true}
        />
      </ThreadHoverCardPopup>
    </Tooltip>
  );
}
