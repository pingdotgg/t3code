import { ProjectId, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useParams } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useCallback, useEffect, useRef } from "react";

import { stackedThreadToast, toastManager } from "../../../../apps/web/src/components/ui/toast.tsx";
import {
  readAllThreadDeployStatuses,
  registerReleaseTrigger,
  setThreadDeployStatus,
  updateProjectDeployStatus,
  type ThreadDeployStatus,
} from "../../../../apps/web/src/product/releaseActions.ts";
import { usePrimaryEnvironmentId } from "../../../../apps/web/src/state/environments.ts";
import { useQuietThreadShells } from "../../../../apps/web/src/state/entities.ts";
import { readTasksWebClient, useTasksWebAccess } from "../environmentApi.ts";
import { isBotThreadId, isSubagentThread } from "./cueThreadStatus.ts";
import { startThreadRelease, useCueReleases } from "./useCueReleases.ts";

function isActiveStatus(status: string | undefined): boolean {
  return (
    status === "running" ||
    status === "starting" ||
    status === "preparing" ||
    status === "queued" ||
    status === "waiting"
  );
}

/**
 * Registers the composer Merge/Deploy trigger against ReleaseService and keeps
 * per-thread deploy status badges and auto-deploy notifications in sync.
 */
export function ReleaseBridgeCoordinator() {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const threads = useQuietThreadShells();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers composer Merge and Deploy buttons against ReleaseService
  useEffect(() => {
    return registerReleaseTrigger(async (environmentId, threadId, kind) => {
      try {
        await startThreadRelease(environmentId, threadId, kind);
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title:
              kind === "merge" ? gt`Merging to main in background` : gt`Deploying in background`,
            description: gt`Your thread stays free. Watch Live for status.`,
          }),
        );
      } catch (error) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: kind === "merge" ? gt`Couldn't start merge` : gt`Couldn't start deploy`,
            description: error instanceof Error ? error.message : gt`Try again.`,
          }),
        );
      }
    });
  }, [gt]);

  if (!primaryEnvironmentId) return null;
  return <ReleaseStatusSync environmentId={primaryEnvironmentId} threads={threads} />;
}

function ReleaseStatusSync(props: {
  readonly environmentId: EnvironmentId;
  readonly threads: ReturnType<typeof useQuietThreadShells>;
}) {
  const gt = useGT();
  const routeParams = useParams({ strict: false });
  const { releases } = useCueReleases(props.environmentId);

  const routeEnvironmentId =
    typeof routeParams.environmentId === "string"
      ? (routeParams.environmentId as EnvironmentId)
      : null;
  const routeThreadId =
    typeof routeParams.threadId === "string" ? (routeParams.threadId as ThreadId) : null;
  const routeAccess = useTasksWebAccess(routeEnvironmentId ?? props.environmentId);
  const releasesRef = useRef(releases);
  const inFlightAutoDeploysRef = useRef(new Set<string>());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest release list readable inside async status refreshes
  useEffect(() => {
    releasesRef.current = releases;
  }, [releases]);

  const refreshThreadDeployStatus = useCallback(
    async (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ): Promise<ThreadDeployStatus | null> => {
      try {
        const status = await readTasksWebClient(environmentId).bots.getDeployStatus({ threadId });
        const deploying =
          environmentId === props.environmentId &&
          releasesRef.current.some(
            (r) =>
              r.status === "running" &&
              r.kind === "deploy" &&
              (r.threadId === threadId ||
                (status.projectId !== null && r.projectId === status.projectId)),
          );
        const nextStatus: ThreadDeployStatus = {
          projectId: status.projectId,
          projectTitle: status.projectTitle,
          branch: status.branch,
          headSha: status.headSha,
          undeployedCommits: status.undeployedCommits,
          hasDeployScript: status.hasDeployScript,
          isSelfApp: status.isSelfApp,
          autoDeploy: status.autoDeploy,
          autoRestartApp: status.autoRestartApp,
          deploying,
        };
        setThreadDeployStatus(environmentId, threadId, nextStatus);
        return nextStatus;
      } catch {
        return null;
      }
    },
    [props.environmentId],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes deploy status whenever the active route thread changes so composer and Live badges stay accurate
  useEffect(() => {
    if (!routeEnvironmentId || !routeThreadId || !routeAccess.canReadAgents) return;
    if (isBotThreadId(routeThreadId)) return;
    void refreshThreadDeployStatus(routeEnvironmentId, routeThreadId);
  }, [refreshThreadDeployStatus, routeAccess.canReadAgents, routeEnvironmentId, routeThreadId]);

  const seenThreadStatesRef = useRef<Map<string, string> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- checks undeployed commits and triggers auto-deploy or deploy prompt toast when a thread completes
  useEffect(() => {
    const nextMap = new Map<string, string>();
    const prevMap = seenThreadStatesRef.current;

    for (const thread of props.threads) {
      if (isBotThreadId(thread.id)) continue;
      if (isSubagentThread(thread)) continue;
      if (thread.archivedAt !== null || thread.settledAt !== null) continue;

      const status = thread.runtime?.status ?? thread.latestRun?.status ?? "idle";
      const key = `${thread.environmentId}:${thread.id}`;
      nextMap.set(key, status);

      if (prevMap === null) continue;
      const previous = prevMap.get(key);
      if (!isActiveStatus(previous) || status !== "completed") continue;

      const title = thread.title.trim() || "your thread";
      const threadEnvironmentId = thread.environmentId;
      const threadId = thread.id;

      void (async () => {
        const deployStatus = await refreshThreadDeployStatus(threadEnvironmentId, threadId);
        if (!deployStatus || !deployStatus.hasDeployScript || deployStatus.undeployedCommits <= 0) {
          return;
        }
        const deployScopeKey = `${threadEnvironmentId}:${deployStatus.projectId ?? threadId}`;
        const alreadyDeploying =
          deployStatus.deploying ||
          inFlightAutoDeploysRef.current.has(deployScopeKey) ||
          (threadEnvironmentId === props.environmentId &&
            releasesRef.current.some(
              (r) =>
                r.status === "running" &&
                r.kind === "deploy" &&
                (r.threadId === threadId ||
                  (deployStatus.projectId !== null && r.projectId === deployStatus.projectId)),
            ));
        if (alreadyDeploying) return;

        if (deployStatus.autoDeploy) {
          inFlightAutoDeploysRef.current.add(deployScopeKey);
          void startThreadRelease(threadEnvironmentId, threadId, "deploy", "auto")
            .catch((error) => {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: gt`Couldn't start deploy`,
                  description: error instanceof Error ? error.message : gt`Try again.`,
                }),
              );
            })
            .finally(() => {
              inFlightAutoDeploysRef.current.delete(deployScopeKey);
            });
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: gt`Auto-deploying ${{ project: deployStatus.projectTitle }}`,
              description:
                !deployStatus.isSelfApp && deployStatus.autoRestartApp
                  ? gt`Building in background and restarting automatically.`
                  : gt`Building in background. You'll be notified when ready.`,
            }),
          );
        } else {
          const count = deployStatus.undeployedCommits;
          const toastTitle =
            count === 1
              ? gt`1 undeployed commit in ${{ project: deployStatus.projectTitle }}`
              : gt`${{ count }} undeployed commits in ${{ project: deployStatus.projectTitle }}`;
          const deployProjectId = deployStatus.projectId;
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: toastTitle,
              description: title,
              actionProps: {
                children: gt`Deploy`,
                onClick: () => {
                  void startThreadRelease(threadEnvironmentId, threadId, "deploy").catch(
                    (error) => {
                      toastManager.add(
                        stackedThreadToast({
                          type: "error",
                          title: gt`Couldn't start deploy`,
                          description: error instanceof Error ? error.message : gt`Try again.`,
                        }),
                      );
                    },
                  );
                },
              },
              ...(deployProjectId
                ? {
                    data: {
                      secondaryActionProps: {
                        children: gt`Auto-deploy`,
                        onClick: () => {
                          void readTasksWebClient(threadEnvironmentId)
                            .bots.setProjectReleasePrefs({
                              projectId: ProjectId.make(deployProjectId),
                              autoDeploy: true,
                            })
                            .then((saved) => {
                              updateProjectDeployStatus(
                                threadEnvironmentId,
                                saved.projectId,
                                (cur) => ({
                                  ...cur,
                                  autoDeploy: saved.autoDeploy,
                                  autoRestartApp: saved.autoRestartApp,
                                }),
                              );
                              return startThreadRelease(threadEnvironmentId, threadId, "deploy");
                            })
                            .catch((error) => {
                              toastManager.add(
                                stackedThreadToast({
                                  type: "error",
                                  title: gt`Couldn't enable auto-deploy`,
                                  description:
                                    error instanceof Error ? error.message : gt`Try again.`,
                                }),
                              );
                            });
                        },
                      },
                    },
                  }
                : {}),
            }),
          );
        }
      })();
    }

    seenThreadStatesRef.current = nextMap;
  }, [gt, props.environmentId, props.threads, refreshThreadDeployStatus]);

  const prevReleaseStatusRef = useRef<Map<string, string> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates deploy status badges on release start/finish
  useEffect(() => {
    const nextMap = new Map<string, string>();
    const prevMap = prevReleaseStatusRef.current;
    const threadsToRefresh = new Set<ThreadId>();

    for (const job of releases) {
      nextMap.set(job.id, job.status);
      const previous = prevMap?.get(job.id);

      if (job.kind === "deploy") {
        if (job.status === "running" && previous !== "running") {
          if (job.projectId) {
            updateProjectDeployStatus(props.environmentId, job.projectId, (cur) => ({
              ...cur,
              deploying: true,
            }));
          }
          threadsToRefresh.add(job.threadId);
          if (routeEnvironmentId === props.environmentId && routeThreadId) {
            threadsToRefresh.add(routeThreadId);
          }
        } else if (previous === "running" && job.status !== "running") {
          const succeeded = job.status === "succeeded";
          if (job.projectId) {
            updateProjectDeployStatus(props.environmentId, job.projectId, (cur) => ({
              ...cur,
              deploying: false,
            }));
          }
          const cachedStatuses = readAllThreadDeployStatuses();
          for (const cached of cachedStatuses) {
            if (cached.environmentId !== props.environmentId) continue;
            if (cached.threadId === job.threadId && succeeded) {
              setThreadDeployStatus(props.environmentId, job.threadId, {
                ...cached.status,
                deploying: false,
                undeployedCommits: 0,
              });
            }
            if (job.projectId !== null && cached.status.projectId === job.projectId) {
              threadsToRefresh.add(cached.threadId);
            }
          }
          threadsToRefresh.add(job.threadId);
          if (routeEnvironmentId === props.environmentId && routeThreadId) {
            threadsToRefresh.add(routeThreadId);
          }
        }
      } else if (job.kind === "merge" && previous === "running" && job.status === "succeeded") {
        for (const cached of readAllThreadDeployStatuses()) {
          if (
            cached.environmentId === props.environmentId &&
            job.projectId !== null &&
            cached.status.projectId === job.projectId
          ) {
            threadsToRefresh.add(cached.threadId);
          }
        }
        threadsToRefresh.add(job.threadId);
        if (routeEnvironmentId === props.environmentId && routeThreadId) {
          threadsToRefresh.add(routeThreadId);
        }
      }
    }

    for (const threadId of threadsToRefresh) {
      if (!isBotThreadId(threadId)) {
        void refreshThreadDeployStatus(props.environmentId, threadId);
      }
    }

    prevReleaseStatusRef.current = nextMap;
  }, [props.environmentId, refreshThreadDeployStatus, releases, routeEnvironmentId, routeThreadId]);

  return null;
}
