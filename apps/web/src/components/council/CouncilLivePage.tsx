import { RegistryContext } from "@effect/atom-react";
import {
  CouncilSessionId,
  EnvironmentId,
  type CouncilMode,
  type CouncilSession,
  type CouncilSessionStatus,
  type ProjectId,
} from "@t3tools/contracts";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useContext } from "react";

import { isElectron } from "~/env";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { councilGetSession, councilListSessions } from "../../state/council";
import { useProjects } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { CouncilSessionBody } from "../chat/CouncilSessionDialog";
import {
  COUNCIL_MODE_LABELS,
  COUNCIL_MODE_OPTIONS,
  COUNCIL_SESSION_STATUS_LABELS,
  councilStatusBadgeVariant,
  councilStatusDotClass,
} from "../chat/councilPanel.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

export type CouncilLiveView = "needs_approval" | "active" | "all";

export interface CouncilLiveSearch {
  readonly env?: string | undefined;
  readonly project?: string | undefined;
  readonly session?: string | undefined;
  readonly view?: CouncilLiveView | undefined;
  readonly mode?: CouncilMode | undefined;
}

const STATUS_PRIORITY: Readonly<Record<CouncilSessionStatus, number>> = {
  waiting_approval: 0,
  running: 1,
  created: 2,
  failed: 3,
  cancelled: 4,
  completed: 5,
};

function matchesView(status: CouncilSessionStatus, view: CouncilLiveView): boolean {
  if (view === "needs_approval") return status === "waiting_approval";
  if (view === "active") return status === "created" || status === "running";
  return true;
}

function compareSessions(left: CouncilSession, right: CouncilSession): number {
  const priorityDiff = STATUS_PRIORITY[left.status] - STATUS_PRIORITY[right.status];
  if (priorityDiff !== 0) return priorityDiff;
  return right.updatedAt.localeCompare(left.updatedAt);
}

function ProjectCouncilSection(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectTitle: string;
  readonly showProjectHeading: boolean;
  readonly view: CouncilLiveView;
  readonly mode: CouncilMode | undefined;
  readonly selectedSessionId: CouncilSessionId | null;
  readonly onSelectSession: (sessionId: CouncilSessionId) => void;
}) {
  const m = useMessages();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const query = useEnvironmentQuery(
    councilListSessions({
      environmentId: props.environmentId,
      input: { projectId: props.projectId },
    }),
    m,
  );
  const filtered = (query.data ?? [])
    .filter(
      (session) =>
        matchesView(session.status, props.view) &&
        (props.mode === undefined || session.mode === props.mode),
    )
    .toSorted(compareSessions);

  if (query.error === null && filtered.length === 0) return null;

  return (
    <section className="space-y-1">
      {props.showProjectHeading ? (
        <h2 className="truncate px-2.5 pt-2 text-2xs font-medium text-muted-foreground">
          {props.projectTitle}
        </h2>
      ) : null}
      {query.error ? (
        <div
          data-council-session-row
          className="rounded-md border border-destructive/30 bg-destructive/8 px-2.5 py-2 text-xs text-destructive-foreground"
        >
          {query.error}
        </div>
      ) : null}
      {filtered.map((session) => {
        const selected = props.selectedSessionId === session.sessionId;
        return (
          <button
            key={session.sessionId}
            type="button"
            data-council-session-row
            aria-current={selected ? "true" : undefined}
            onClick={() => props.onSelectSession(session.sessionId)}
            className={cn(
              "flex w-full cursor-pointer items-start gap-2.5 rounded-md border px-2.5 py-2 text-left transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              selected
                ? "border-border bg-accent text-foreground"
                : "border-transparent hover:bg-accent/50",
            )}
          >
            <span
              className={cn(
                "mt-1.5 size-2 shrink-0 rounded-full",
                councilStatusDotClass(session.status),
              )}
              aria-hidden
            />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="truncate text-xs font-medium text-foreground">{session.title}</div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge size="sm" variant="outline">
                  {m(COUNCIL_MODE_LABELS[session.mode])}
                </Badge>
                <Badge size="sm" variant={councilStatusBadgeVariant(session.status)}>
                  {m(COUNCIL_SESSION_STATUS_LABELS[session.status])}
                </Badge>
                <span className="text-2xs text-muted-foreground">
                  {formatRelativeTimeLabel(session.updatedAt, nowMs, m)}
                </span>
              </div>
            </div>
          </button>
        );
      })}
    </section>
  );
}

export function CouncilLivePage() {
  const search = useSearch({ from: "/_chat/council" });
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const gt = useGT();
  const m = useMessages();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const allProjects = useProjects();

  const connected = environments.filter((environment) =>
    connectedIds.includes(environment.environmentId),
  );
  const asked = search.env === undefined ? null : EnvironmentId.make(search.env);
  const environmentId =
    asked !== null
      ? (connected.find((environment) => environment.environmentId === asked)?.environmentId ??
        null)
      : (connected.find((environment) => environment.environmentId === primaryEnvironmentId)
          ?.environmentId ??
        connected[0]?.environmentId ??
        null);
  const awayLabel =
    asked !== null && environmentId === null
      ? (environments.find((environment) => environment.environmentId === asked)?.label ?? asked)
      : null;

  const envProjects =
    environmentId === null
      ? []
      : allProjects.filter((project) => project.environmentId === environmentId);
  const activeProjectId =
    search.project !== undefined && envProjects.some((project) => project.id === search.project)
      ? search.project
      : undefined;
  const visibleProjects =
    activeProjectId === undefined
      ? envProjects
      : envProjects.filter((project) => project.id === activeProjectId);

  const view: CouncilLiveView = search.view ?? "all";
  const selectedSessionId =
    search.session === undefined ? null : CouncilSessionId.make(search.session);

  const snapshotQuery = useEnvironmentQuery(
    environmentId === null || selectedSessionId === null
      ? null
      : councilGetSession({
          environmentId,
          input: { sessionId: selectedSessionId },
        }),
    m,
  );
  const snapshot = snapshotQuery.data;

  const updateSearch = (patch: Partial<CouncilLiveSearch>, replace = true) => {
    void navigate({
      to: "/council",
      search: {
        env: environmentId ?? search.env,
        project: activeProjectId,
        session: search.session,
        view: view === "all" ? undefined : view,
        mode: search.mode,
        ...patch,
      },
      replace,
    });
  };

  const refreshAll = () => {
    if (environmentId === null) return;
    for (const project of visibleProjects) {
      registry.refresh(
        councilListSessions({
          environmentId,
          input: { projectId: project.id },
        }),
      );
    }
    if (selectedSessionId !== null) {
      snapshotQuery.refresh();
    }
  };

  const environmentItems = connected.map((environment) => ({
    value: environment.environmentId,
    label: environment.label,
  }));
  const projectItems = [
    { value: "", label: gt`All projects` },
    ...envProjects.map((project) => ({ value: project.id, label: project.title })),
  ];
  const modeItems = [
    { value: "", label: gt`All modes` },
    ...COUNCIL_MODE_OPTIONS.map((mode) => ({ value: mode, label: m(COUNCIL_MODE_LABELS[mode]) })),
  ];

  const showEnvironmentSelect =
    (connected.length > 1 && environmentId !== null) ||
    (awayLabel !== null && connected.length > 0);
  const environmentSelect = showEnvironmentSelect ? (
    <div className="max-w-52 shrink-0">
      <Select
        value={environmentId ?? asked}
        onValueChange={(next) => {
          if (next !== null) {
            void navigate({
              to: "/council",
              search: { env: next, view: view === "all" ? undefined : view },
              replace: true,
            });
          }
        }}
        items={environmentItems}
      >
        <SelectTrigger size="sm" aria-label={gt`Environment`}>
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          {environmentItems.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  ) : null;

  return (
    <SidebarInset
      {...workspaceAreaProps("council", 1)}
      className="flex h-dvh min-h-0 flex-col overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron}>
        <WorkspaceBreadcrumb ariaLabel={gt`Council navigation`} className="min-w-0">
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">
              <WorkspaceBreadcrumbText>
                <T>Council</T>
              </WorkspaceBreadcrumbText>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        <div className="min-w-0 flex-1" />
        {environmentId !== null ? (
          <div className="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
            <Button size="sm" variant="outline" onClick={refreshAll}>
              <RefreshCwIcon aria-hidden />
              <T>Refresh</T>
            </Button>
          </div>
        ) : null}
      </WorkspacePageHeader>

      {environmentId === null ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 border-t border-border/65 p-6 text-sm text-muted-foreground">
          {awayLabel ? (
            <T>
              Environment <Var>{awayLabel}</Var> is offline.
            </T>
          ) : (
            <T>Connect to an environment to inspect Council sessions.</T>
          )}
          {environmentSelect}
        </div>
      ) : (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border/65 px-3 py-2">
            {environmentSelect}

            {envProjects.length > 1 ? (
              <div className="max-w-52 shrink-0">
                <Select
                  value={activeProjectId ?? ""}
                  onValueChange={(next) => {
                    if (next !== null) {
                      updateSearch({ project: next || undefined, session: undefined });
                    }
                  }}
                  items={projectItems}
                >
                  <SelectTrigger size="sm" aria-label={gt`Project filter`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {projectItems.map((item) => (
                      <SelectItem key={item.value || "all"} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}

            <div className="shrink-0">
              <Select
                value={search.mode ?? ""}
                onValueChange={(next) => {
                  if (next !== null) {
                    updateSearch({
                      mode: (next || undefined) as CouncilMode | undefined,
                    });
                  }
                }}
                items={modeItems}
              >
                <SelectTrigger size="sm" aria-label={gt`Mode filter`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {modeItems.map((item) => (
                    <SelectItem key={item.value || "all"} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <ToggleGroup
              aria-label={gt`Filter council sessions`}
              size="sm"
              value={[view]}
              onValueChange={(next) => {
                const candidate = next[0];
                if (
                  candidate === "needs_approval" ||
                  candidate === "active" ||
                  candidate === "all"
                ) {
                  updateSearch({ view: candidate === "all" ? undefined : candidate });
                }
              }}
            >
              <Toggle value="needs_approval">
                <T>Needs approval</T>
              </Toggle>
              <Toggle value="active">
                <T>Active</T>
              </Toggle>
              <Toggle value="all">
                <T>All</T>
              </Toggle>
            </ToggleGroup>
          </div>

          <div className="grid min-h-0 flex-1 grid-cols-1 border-t border-border/65 md:grid-cols-[20rem_minmax(0,1fr)]">
            <aside className="min-h-0 border-b border-border/65 md:border-r md:border-b-0">
              <ScrollArea>
                <div className="group/council-list space-y-2 p-2">
                  {visibleProjects.map((project) => (
                    <ProjectCouncilSection
                      key={project.id}
                      environmentId={environmentId}
                      projectId={project.id}
                      projectTitle={project.title}
                      showProjectHeading={
                        activeProjectId === undefined && visibleProjects.length > 1
                      }
                      view={view}
                      mode={search.mode}
                      selectedSessionId={selectedSessionId}
                      onSelectSession={(sessionId) => updateSearch({ session: sessionId }, false)}
                    />
                  ))}
                  <div className="px-3 py-8 text-center text-xs text-muted-foreground group-has-[[data-council-session-row]]/council-list:hidden">
                    {visibleProjects.length === 0 ? (
                      <T>No projects in this environment yet.</T>
                    ) : (
                      <T>No council sessions match the current filters.</T>
                    )}
                  </div>
                </div>
              </ScrollArea>
            </aside>

            <main className="min-h-0 flex-1">
              {selectedSessionId === null ? (
                <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
                  <T>Select a council session to inspect its transcript and approvals.</T>
                </div>
              ) : (
                <div className="flex h-full min-h-0 flex-col">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/65 px-4 py-3">
                    <div className="min-w-0 space-y-1">
                      <h2 className="truncate text-sm font-medium text-foreground">
                        {snapshot?.session.title ?? gt`Council session`}
                      </h2>
                      {snapshot ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge size="sm" variant="outline">
                            {m(COUNCIL_MODE_LABELS[snapshot.session.mode])}
                          </Badge>
                          <Badge
                            size="sm"
                            variant={councilStatusBadgeVariant(snapshot.session.status)}
                          >
                            {m(COUNCIL_SESSION_STATUS_LABELS[snapshot.session.status])}
                          </Badge>
                          <span className="text-2xs text-muted-foreground">
                            <T>
                              Revision <Var>{snapshot.session.revision}</Var> · Event{" "}
                              <Var>{snapshot.latestEventSequence}</Var>
                            </T>
                          </span>
                        </div>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {snapshot ? (
                        <Button
                          size="xs"
                          variant="outline"
                          render={
                            <Link
                              to="/$environmentId/$threadId"
                              params={{
                                environmentId,
                                threadId: snapshot.session.hostThreadId,
                              }}
                            />
                          }
                        >
                          <ExternalLinkIcon aria-hidden />
                          <T>Open thread</T>
                        </Button>
                      ) : null}
                      <Button size="xs" variant="ghost" onClick={snapshotQuery.refresh}>
                        <RefreshCwIcon aria-hidden />
                        <T>Refresh</T>
                      </Button>
                    </div>
                  </div>

                  <ScrollArea>
                    <div className="p-4">
                      {snapshotQuery.error ? (
                        <p className="text-xs text-destructive-foreground">{snapshotQuery.error}</p>
                      ) : snapshotQuery.isPending && snapshot === null ? (
                        <p className="text-xs text-muted-foreground">
                          <T>Loading session...</T>
                        </p>
                      ) : snapshot ? (
                        <CouncilSessionBody
                          environmentId={environmentId}
                          snapshot={snapshot}
                          onUpdated={refreshAll}
                        />
                      ) : null}
                    </div>
                  </ScrollArea>
                </div>
              )}
            </main>
          </div>
        </>
      )}
    </SidebarInset>
  );
}
