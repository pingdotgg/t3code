import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  continuityAlertSeverityLabel,
  continuityDestinationLabel,
  continuityReasonLabel,
  filterContinuityItems,
  findContinuityItemByThread,
  mergeMultiEnvironmentContinuity,
  type ContinuityEnvironmentInput,
} from "@t3tools/client-runtime/state/thread-continuity";
import {
  AuthAccessWriteScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ContinuityDestination,
  type ContinuitySnapshotResult,
} from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { mSource, T, useGT, useMessages, Var } from "gt-react";
import {
  ActivityIcon,
  AlertTriangleIcon,
  ClipboardListIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { useNowMinute } from "../../hooks/useNowMinute";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { controlPlaneEnvironment } from "../../state/controlPlane";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
  type EnvironmentPresentation,
} from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { LoadingLine } from "../LoadingLine";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { ContinuityAuditPanel } from "./ContinuityAuditPanel";
import { ContinuityDetail } from "./ContinuityDetail";
import { ContinuityModeDialog } from "./ContinuityModeDialog";

export interface ContinuitySearch {
  readonly env?: string | undefined;
  readonly tab?: "all" | ContinuityDestination | undefined;
  readonly project?: string | undefined;
  readonly q?: string | undefined;
  readonly thread?: string | undefined;
  readonly view?: "audit" | undefined;
}

const DESTINATION_TABS: ReadonlyArray<"all" | ContinuityDestination> = [
  "all",
  "needs_you",
  "can_resume",
  "waiting",
  "running",
  "closed",
];

function destinationToneVariant(destination: ContinuityDestination) {
  if (destination === "can_resume") return "success" as const;
  if (destination === "needs_you") return "warning" as const;
  if (destination === "running") return "info" as const;
  return "outline" as const;
}

function failureText(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const err = squashAtomCommandFailure(result);
  return err instanceof Error ? (thrownErrorMessage(err, mSource) ?? err.message) : String(err);
}

export function ContinuityPage() {
  const search = useSearch({ from: "/_chat/continuity" });
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();

  const activeEnvId =
    search.env !== undefined
      ? EnvironmentId.make(search.env)
      : (primaryEnvironmentId ?? connectedIds[0] ?? environments[0]?.environmentId ?? null);
  const activeEnvironment =
    environments.find((env) => env.environmentId === activeEnvId) ?? environments[0] ?? null;

  if (activeEnvironment === null) {
    return (
      <SidebarInset {...workspaceAreaProps("continuity", 1)} className="min-h-0 overflow-hidden">
        <WorkspacePageHeader
          electron={isElectron}
          className="justify-between border-b border-border"
        >
          <WorkspaceBreadcrumb ariaLabel={gt`Continuity breadcrumb`}>
            <WorkspaceBreadcrumbItem>
              <WorkspaceBreadcrumbText>
                <T>Continuity</T>
              </WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="flex flex-1 items-center justify-center p-6">
          <Empty size="compact">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ActivityIcon />
              </EmptyMedia>
              <EmptyTitle>
                <T>No environment connected</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Connect an environment to inspect thread continuity and contracts.</T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </div>
      </SidebarInset>
    );
  }

  return (
    <ContinuityEnvironmentBoard
      key={activeEnvironment.environmentId}
      activeEnvironment={activeEnvironment}
      environments={environments}
      connectedIds={connectedIds}
      search={search}
    />
  );
}

function ContinuityEnvironmentBoard({
  activeEnvironment,
  environments,
  connectedIds,
  search,
}: {
  readonly activeEnvironment: EnvironmentPresentation;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly connectedIds: ReadonlyArray<EnvironmentId>;
  readonly search: ContinuitySearch;
}) {
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const projects = useProjects();
  const allShells = useQuietThreadShells();

  const snapshotAtom = controlPlaneEnvironment.continuitySnapshot({
    environmentId: activeEnvironment.environmentId,
    input: { includeClosed: true },
  });
  const auditAtom = controlPlaneEnvironment.continuityAuditList({
    environmentId: activeEnvironment.environmentId,
    input: { limit: 100 },
  });
  const snapshotResult = useAtomValue(snapshotAtom);
  const auditResult = useAtomValue(auditAtom);
  const refreshSnapshot = useAtomRefresh(snapshotAtom);
  const refreshAudit = useAtomRefresh(auditAtom);
  const evaluateAll = useAtomCommand(controlPlaneEnvironment.continuityEvaluate);
  const canEvaluate = useAtomValue(
    controlPlaneEnvironment.continuityEvaluate.permissionAtom(activeEnvironment.environmentId),
  );
  const canWriteAccess = useEnvironmentScope(activeEnvironment.environmentId, AuthAccessWriteScope);

  const [modeDialogOpen, setModeDialogOpen] = useState(false);
  const [evaluating, setEvaluating] = useState(false);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);

  const updateSearch = (patch: Partial<ContinuitySearch>) => {
    void navigate({
      to: "/continuity",
      search: {
        ...search,
        ...patch,
      },
      replace: true,
    });
  };

  const projectNamesById = new Map<ProjectId, string>();
  for (const project of projects) {
    projectNamesById.set(project.id, project.title);
  }

  const activeEnvConnected = connectedIds.includes(activeEnvironment.environmentId);
  const serverSnapshot: ContinuitySnapshotResult | null =
    activeEnvConnected && AsyncResult.isSuccess(snapshotResult) ? snapshotResult.value : null;

  const snapshotPending =
    activeEnvironment.connection.phase === "connecting" ||
    (activeEnvConnected && AsyncResult.isInitial(snapshotResult));

  const envInputs: ReadonlyArray<ContinuityEnvironmentInput> = [
    {
      environmentId: activeEnvironment.environmentId,
      environmentLabel: activeEnvironment.label,
      connected: activeEnvConnected,
      snapshot: serverSnapshot,
      fallbackShells: allShells.filter(
        (shell) => shell.environmentId === activeEnvironment.environmentId,
      ),
      projectNamesById,
    },
  ];

  const merged = mergeMultiEnvironmentContinuity(
    envInputs,
    serverSnapshot?.reconciledAt ?? nowMinute,
  );
  const activeTab: "all" | ContinuityDestination = search.tab ?? "all";
  const selectedProjectId = search.project ? ProjectId.make(search.project) : null;
  const filteredItems = filterContinuityItems(merged.items, {
    destination: activeTab,
    environmentId: null,
    projectId: selectedProjectId,
    query: search.q ?? "",
  });

  const selectedItem =
    findContinuityItemByThread(
      filteredItems,
      activeEnvironment.environmentId,
      search.thread ? ThreadId.make(search.thread) : null,
    ) ??
    filteredItems[0] ??
    null;

  const envProjects = projects.filter(
    (project) => project.environmentId === activeEnvironment.environmentId,
  );

  const mode = serverSnapshot?.config.mode ?? "shadow";
  const paused = serverSnapshot?.config.paused ?? false;
  const isAuditView = search.view === "audit";

  const handleRefresh = () => {
    refreshSnapshot();
    refreshAudit();
  };

  const handleEvaluate = async () => {
    setEvaluating(true);
    const result = await evaluateAll({
      environmentId: activeEnvironment.environmentId,
      input: { dryRun: mode !== "pilot" },
    });
    setEvaluating(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title:
          result.value.admittedCount > 0
            ? gt`Evaluated and admitted`
            : gt`Shadow evaluation complete`,
        description: gt`${{ evaluated: result.value.evaluatedCount }} threads · ${{ eligible: result.value.eligibleCount }} eligible · ${{ admitted: result.value.admittedCount }} admitted`,
      });
      handleRefresh();
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not evaluate continuity`,
        description: failureText(result),
      });
    }
  };

  const auditData = AsyncResult.isSuccess(auditResult) ? auditResult.value : null;

  const headerActions = (
    <>
      <Button
        size="sm"
        variant="outline"
        onClick={() => updateSearch({ view: isAuditView ? undefined : "audit" })}
      >
        <ClipboardListIcon />
        {isAuditView ? <T>Board</T> : <T>Audit</T>}
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={serverSnapshot === null}
        onClick={() => setModeDialogOpen(true)}
      >
        <SlidersHorizontalIcon />
        <T>Mode & limits</T>
      </Button>
      <Button
        size="sm"
        disabled={evaluating || !activeEnvConnected || !canEvaluate}
        onClick={() => void handleEvaluate()}
      >
        <RefreshCwIcon />
        <T>Evaluate now</T>
      </Button>
    </>
  );

  return (
    <SidebarInset {...workspaceAreaProps("continuity", 1)} className="min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="justify-between border-b border-border">
        <div className="flex min-w-0 items-center gap-3">
          <WorkspaceBreadcrumb ariaLabel={gt`Continuity breadcrumb`}>
            <WorkspaceBreadcrumbItem>
              <WorkspaceBreadcrumbText>
                <T>Continuity</T>
              </WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          <Badge variant={mode === "pilot" && !paused ? "warning" : "outline"} size="sm">
            <ActivityIcon />
            {mode === "pilot" ? (
              paused ? (
                <T>Pilot paused</T>
              ) : (
                <T>Pilot active</T>
              )
            ) : (
              <T>Shadow mode</T>
            )}
          </Badge>
        </div>

        <div className="hidden shrink-0 items-center gap-2 sm:flex">{headerActions}</div>
      </WorkspacePageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both p-4 sm:p-6">
        <div className="mx-auto max-w-7xl space-y-4">
          <div className="flex flex-wrap items-center gap-2 sm:hidden">{headerActions}</div>
          {environments.length > 1 ? (
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={activeEnvironment.environmentId}
                onValueChange={(value) => {
                  if (typeof value === "string" && value.length > 0) {
                    updateSearch({ env: value, project: undefined, thread: undefined });
                  }
                }}
              >
                <SelectTrigger aria-label={gt`Environment`}>
                  <SelectValue>{activeEnvironment.label}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {environments.map((environment) => (
                    <SelectItem key={environment.environmentId} value={environment.environmentId}>
                      {environment.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}

          {snapshotPending ? (
            <LoadingLine />
          ) : (
            <>
              {merged.partialCoverage ? (
                <Alert variant="warning">
                  <AlertTriangleIcon />
                  <AlertTitle>
                    <T>Partial coverage</T>
                  </AlertTitle>
                  <AlertDescription>
                    <T>
                      Showing local fallback status while server continuity data is unavailable. No
                      automatic resumes are permitted under partial coverage.
                    </T>
                  </AlertDescription>
                </Alert>
              ) : null}

              {isAuditView ? (
                <ContinuityAuditPanel
                  causeMetrics={auditData?.causeMetrics ?? merged.causeMetrics}
                  openEpisodes={auditData?.openEpisodes ?? merged.openEpisodes}
                  indeterminateEpisodes={
                    auditData?.indeterminateEpisodes ?? merged.indeterminateEpisodes
                  }
                  decisions={auditData?.decisions ?? []}
                  onSelectThread={(threadId) => {
                    updateSearch({ view: undefined, thread: threadId });
                    setMobileDetailOpen(true);
                  }}
                />
              ) : (
                <>
                  <div className="max-w-full overflow-x-auto pb-1">
                    <ToggleGroup
                      value={[activeTab]}
                      onValueChange={(values) => {
                        const next = values[0];
                        if (
                          next === "all" ||
                          next === "can_resume" ||
                          next === "needs_you" ||
                          next === "waiting" ||
                          next === "running" ||
                          next === "closed"
                        ) {
                          updateSearch({ tab: next === "all" ? undefined : next });
                        }
                      }}
                    >
                      {DESTINATION_TABS.map((tab) => (
                        <Toggle key={tab} value={tab}>
                          {tab === "all" ? <T>All</T> : m(continuityDestinationLabel(tab))}{" "}
                          <span className="font-mono text-xs text-muted-foreground">
                            {merged.counts[tab]}
                          </span>
                        </Toggle>
                      ))}
                    </ToggleGroup>
                  </div>

                  <div className="grid grid-cols-1 gap-4 md:grid-cols-[minmax(280px,36%)_minmax(0,1fr)]">
                    <aside
                      className={
                        mobileDetailOpen && selectedItem !== null
                          ? "hidden rounded-lg border border-border bg-card md:block"
                          : "rounded-lg border border-border bg-card"
                      }
                    >
                      <div className="flex flex-col gap-2 border-b border-border p-3">
                        <Input
                          type="search"
                          value={search.q ?? ""}
                          onChange={(event) => updateSearch({ q: event.target.value || undefined })}
                          placeholder={gt`Search threads`}
                          aria-label={gt`Search threads`}
                        />
                        <Select
                          value={search.project ?? "__all__"}
                          onValueChange={(value) =>
                            updateSearch({
                              project:
                                value === "__all__" || typeof value !== "string"
                                  ? undefined
                                  : value,
                            })
                          }
                        >
                          <SelectTrigger aria-label={gt`Project`}>
                            <SelectValue>
                              {selectedProjectId === null
                                ? gt`All projects`
                                : (envProjects.find((project) => project.id === selectedProjectId)
                                    ?.title ?? gt`All projects`)}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="__all__">
                              <T>All projects</T>
                            </SelectItem>
                            {envProjects.map((project) => (
                              <SelectItem key={project.id} value={project.id}>
                                {project.title}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </div>

                      <div className="max-h-[68vh] divide-y divide-border overflow-y-auto">
                        {filteredItems.length === 0 ? (
                          <div className="p-6">
                            <Empty size="compact">
                              <EmptyHeader>
                                <EmptyMedia variant="icon">
                                  <ActivityIcon />
                                </EmptyMedia>
                                <EmptyTitle>
                                  <T>No threads match</T>
                                </EmptyTitle>
                                <EmptyDescription>
                                  <T>Clear the filters or select another destination.</T>
                                </EmptyDescription>
                              </EmptyHeader>
                            </Empty>
                          </div>
                        ) : (
                          filteredItems.map((item) => {
                            const selected =
                              selectedItem !== null &&
                              selectedItem.threadId === item.threadId &&
                              selectedItem.environmentId === item.environmentId;
                            return (
                              <button
                                key={`${item.environmentId}:${item.threadId}`}
                                type="button"
                                aria-current={selected ? "true" : undefined}
                                className={
                                  selected
                                    ? "flex w-full flex-col gap-1.5 bg-accent/60 px-4 py-3 text-left"
                                    : "flex w-full flex-col gap-1.5 px-4 py-3 text-left hover:bg-accent/30"
                                }
                                onClick={() => {
                                  updateSearch({ thread: item.threadId });
                                  setMobileDetailOpen(true);
                                }}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <Badge
                                    variant={destinationToneVariant(item.destination)}
                                    size="sm"
                                  >
                                    {m(continuityDestinationLabel(item.destination))}
                                  </Badge>
                                  <span className="truncate text-xs text-muted-foreground">
                                    {item.projectName ?? item.environmentLabel}
                                  </span>
                                </div>
                                <span className="line-clamp-1 text-sm font-medium text-foreground">
                                  {item.title}
                                </span>
                                <span className="line-clamp-1 text-xs text-muted-foreground">
                                  {m(continuityReasonLabel(item.primaryReason))}
                                </span>
                              </button>
                            );
                          })
                        )}
                      </div>
                    </aside>

                    <section
                      className={
                        mobileDetailOpen && selectedItem !== null
                          ? "rounded-lg border border-border bg-card"
                          : "hidden rounded-lg border border-border bg-card md:block"
                      }
                    >
                      {selectedItem === null ? (
                        <div className="p-8">
                          <Empty size="compact">
                            <EmptyHeader>
                              <EmptyMedia variant="icon">
                                <ActivityIcon />
                              </EmptyMedia>
                              <EmptyTitle>
                                <T>Select a thread</T>
                              </EmptyTitle>
                              <EmptyDescription>
                                <T>
                                  Inspect stop reason, contract, workspace isolation, and audit
                                  history.
                                </T>
                              </EmptyDescription>
                            </EmptyHeader>
                          </Empty>
                        </div>
                      ) : (
                        <ContinuityDetail
                          key={`${selectedItem.environmentId}:${selectedItem.threadId}`}
                          item={selectedItem}
                          config={serverSnapshot?.config ?? null}
                          onBack={() => setMobileDetailOpen(false)}
                          onRefresh={handleRefresh}
                          onContractSaved={(threadId) => {
                            updateSearch({ thread: threadId });
                            handleRefresh();
                          }}
                        />
                      )}
                    </section>
                  </div>

                  {merged.unboundAlerts.length > 0 ? (
                    <section className="rounded-lg border border-border bg-card">
                      <div className="border-b border-border px-4 py-3">
                        <h2 className="text-sm font-semibold text-foreground">
                          <T>
                            Unbound alerts (<Var>{merged.unboundAlerts.length}</Var>)
                          </T>
                        </h2>
                        <p className="text-xs text-muted-foreground">
                          <T>Tracked separately so each root thread counts exactly once above.</T>
                        </p>
                      </div>
                      <div className="divide-y divide-border">
                        {merged.unboundAlerts.map((alert) => (
                          <div key={alert.id} className="space-y-1 px-4 py-3">
                            <div className="flex items-center gap-2">
                              <Badge
                                variant={
                                  alert.severity === "danger"
                                    ? "error"
                                    : alert.severity === "warn"
                                      ? "warning"
                                      : "info"
                                }
                                size="sm"
                              >
                                {m(continuityAlertSeverityLabel(alert.severity))}
                              </Badge>
                              <span className="text-sm font-medium text-foreground">
                                {alert.title}
                              </span>
                            </div>
                            <p className="text-xs text-muted-foreground">{alert.detail}</p>
                          </div>
                        ))}
                      </div>
                    </section>
                  ) : null}
                </>
              )}
            </>
          )}
        </div>
      </div>

      {modeDialogOpen && serverSnapshot !== null ? (
        <ContinuityModeDialog
          open={modeDialogOpen}
          onOpenChange={setModeDialogOpen}
          environmentId={activeEnvironment.environmentId}
          environmentLabel={activeEnvironment.label}
          config={serverSnapshot.config}
          canWriteAccess={canWriteAccess}
          onSaved={handleRefresh}
        />
      ) : null}
    </SidebarInset>
  );
}
