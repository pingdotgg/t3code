import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { RadarIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { useNowMinute } from "../../hooks/useNowMinute";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useEnvironmentIdentities } from "../../state/environments";
import { useDelegatedUnderParent, useProjects, useQuietThreadShells } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiStateStore } from "../../uiStateStore";
import { ApprovalText } from "../chat/ApprovalText";
import { ComposerPendingApprovalActions } from "../chat/ComposerPendingApprovalActions";
import {
  RelativeTimeLabel,
  resolveSidebarThreadStatus,
  ThreadTopStatusLabel,
} from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  collectMissionThreads,
  MISSION_GROUPS,
  type MissionEntry,
  type MissionGroup,
} from "./mission.logic";
import { missionMiniSupported, openMissionMini } from "./MissionMiniWindow";

function MissionApproval(props: { threadRef: ScopedThreadRef; approval: ThreadPendingApproval }) {
  const { threadRef, approval } = props;
  const gt = useGT();
  const canRespond = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-2 border-t border-border px-3 py-2 text-xs">
      <ApprovalText text={approval.detail || approval.requestKind} />
      <div className="flex flex-wrap gap-2">
        {canRespond && approval.responseCapability === "live" ? (
          <ComposerPendingApprovalActions
            environmentId={threadRef.environmentId}
            requestId={approval.requestId}
            isResponding={responding}
            canRespond
            options={approval.options}
            onRespondToApproval={async (requestId, decision) => {
              if (responding) return;
              setResponding(true);
              setError(null);
              const result = await respond({
                environmentId: threadRef.environmentId,
                input: { threadId: threadRef.threadId, requestId, decision },
              });
              if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                const failure = squashAtomCommandFailure(result);
                setError(
                  failure instanceof Error
                    ? failure.message
                    : gt`Failed to submit approval decision.`,
                );
              }
              setResponding(false);
              return result;
            }}
          />
        ) : (
          <Button
            variant="outline"
            size="xs"
            render={
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId: threadRef.environmentId, threadId: threadRef.threadId }}
              />
            }
          >
            <T>Open thread</T>
          </Button>
        )}
      </div>
      {error !== null ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// Mounted only for a thread that asks for approval, so the others hold no detail subscription.
function MissionApprovals({ threadRef }: { threadRef: ScopedThreadRef }) {
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  return pending?.approvals.map((approval) => (
    <MissionApproval key={approval.requestId} threadRef={threadRef} approval={approval} />
  ));
}

function MissionRow(props: {
  entry: MissionEntry;
  projectTitle: string | null;
  environmentLabel: string | null;
}) {
  const { entry, projectTitle, environmentLabel } = props;
  const { thread } = entry;
  const gt = useGT();
  const { status, topStatus } = resolveSidebarThreadStatus(thread, entry.lastVisitedAt, null, gt);
  const threadRef = { environmentId: thread.environmentId, threadId: thread.id };
  const where = [projectTitle, environmentLabel].filter((part) => part !== null).join(" · ");
  return (
    <li className="overflow-hidden rounded-lg border border-border bg-card">
      <Link
        to="/$environmentId/$threadId"
        params={{ environmentId: thread.environmentId, threadId: thread.id }}
        className="flex items-center gap-3 px-3 py-2 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="w-28 shrink-0 text-xs">
          {topStatus === null ? null : (
            <ThreadTopStatusLabel topStatus={topStatus} status={status} thread={thread} />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate font-medium">{thread.title}</span>
        <span className="min-w-0 max-w-[40%] truncate text-xs text-muted-foreground">{where}</span>
        <span className="min-w-8 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
          <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
        </span>
      </Link>
      {entry.group === "needs" && thread.hasPendingApprovals ? (
        <MissionApprovals threadRef={threadRef} />
      ) : null}
    </li>
  );
}

export function MissionControlPage() {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const threads = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById);
  const projects = useProjects();
  const environments = useEnvironmentIdentities();
  const entries = collectMissionThreads(
    threads,
    delegatedUnderParent,
    localLastVisitedAt,
    `${nowMinute}:00.000Z`,
  );
  const titles: Record<MissionGroup, string> = {
    needs: gt`Needs you`,
    working: gt({ context: "mission control group" })`Working`,
    done: gt({ context: "mission control group" })`Done`,
    failed: gt({ context: "mission control group" })`Failed`,
  };
  return (
    <SidebarInset
      {...workspaceAreaProps("mission", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Mission control breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T>Mission control</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          {missionMiniSupported ? (
            <Button
              size="sm"
              variant="outline"
              className="[-webkit-app-region:no-drag]"
              onClick={() => void openMissionMini()}
            >
              <T>Mini window</T>
            </Button>
          ) : null}
        </WorkspacePageHeader>
        {entries.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <RadarIcon />
              </EmptyMedia>
              <EmptyTitle>
                <T>Nothing needs your attention</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Threads that wait on you, run, finish or fail show up here.</T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ScrollArea className="min-h-0 flex-1" observeContent>
            <WorkspacePageContainer width="wide">
              {MISSION_GROUPS.map((group) => {
                const rows = entries.filter((entry) => entry.group === group);
                if (rows.length === 0) return null;
                return (
                  <section key={group} aria-label={titles[group]} className="flex flex-col gap-2">
                    <h2 className="text-sm font-medium text-muted-foreground">
                      {titles[group]} · {rows.length}
                    </h2>
                    <ul className="flex flex-col gap-2">
                      {rows.map((entry) => (
                        <MissionRow
                          key={`${entry.thread.environmentId}:${entry.thread.id}`}
                          entry={entry}
                          projectTitle={
                            projects.find(
                              (project) =>
                                project.environmentId === entry.thread.environmentId &&
                                project.id === entry.thread.projectId,
                            )?.title ?? null
                          }
                          environmentLabel={
                            environments.length > 1
                              ? (environments.find(
                                  (environment) =>
                                    environment.environmentId === entry.thread.environmentId,
                                )?.label ?? null)
                              : null
                          }
                        />
                      ))}
                    </ul>
                  </section>
                );
              })}
            </WorkspacePageContainer>
          </ScrollArea>
        )}
      </div>
    </SidebarInset>
  );
}
