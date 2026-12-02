import { useDirectTeamWeb } from "./useDirectTeamWeb";
import { TeamId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useLayoutEffect } from "react";
import {
  resolveOwningTeamEnvironment,
  resolveProjectTeamAssignment,
  resolveThreadTeamId,
} from "@t3tools/client-runtime/team";
import type { EnvironmentId, ProjectId, RepositoryIdentity, ThreadId } from "@t3tools/contracts";
import { useClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useTeamStatesByEnvironment } from "~/state/team";
import { useThreadSelectionStore } from "~/threadSelectionStore";
import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { WorkspaceAvatar } from "./WorkspaceAvatar";

const WORKSPACE_STORAGE_KEY = "t3.team.sidebar-workspace";
function readSidebarWorkspace(): TeamId | null {
  const saved =
    typeof sessionStorage === "undefined" ? null : sessionStorage.getItem(WORKSPACE_STORAGE_KEY);
  return saved === null ? null : TeamId.make(saved);
}
const workspaceAtom = Atom.make(readSidebarWorkspace()).pipe(Atom.keepAlive);

export function selectSidebarWorkspace(teamId: TeamId | null) {
  if (appAtomRegistry.get(workspaceAtom) !== teamId) {
    useThreadSelectionStore.getState().clearSelection();
    appAtomRegistry.set(workspaceAtom, teamId);
  }
  if (typeof sessionStorage === "undefined") return;
  if (teamId === null) sessionStorage.removeItem(WORKSPACE_STORAGE_KEY);
  else sessionStorage.setItem(WORKSPACE_STORAGE_KEY, teamId);
}

export function useWorkspaceTeams() {
  const states = useTeamStatesByEnvironment();
  return [
    ...new Map(
      [...states.values()].flatMap(({ team }) => (team ? [[team.id, team] as const] : [])),
    ).values(),
  ];
}

type Project = {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
};

type Thread = {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly projectId: ProjectId;
};

export function useSidebarWorkspace(
  projects: ReadonlyMap<string, Project>,
  routeThread: Thread | undefined,
) {
  const states = useTeamStatesByEnvironment();
  const teams = useWorkspaceTeams();
  const selected = useAtomValue(workspaceAtom);
  const directTeamWeb = useDirectTeamWeb();
  const personalEnabled =
    useClientSettings((settings) => settings.personalWorkspaceEnabled) && !directTeamWeb;
  const projectTeam = (project: Project) =>
    resolveOwningTeamEnvironment({ environmentId: project.environmentId, teamStates: states })
      ?.teamState.team?.id ??
    resolveProjectTeamAssignment({ project, teamStates: states })?.team.id ??
    null;
  const threadTeam = (thread: Thread) =>
    resolveThreadTeamId({
      environmentId: thread.environmentId,
      threadId: thread.id,
      project: projects.get(`${thread.environmentId}:${thread.projectId}`),
      teamStates: states,
    });
  const routeWorkspace =
    routeThread && teams.length > 0
      ? {
          key: `${routeThread.environmentId}:${routeThread.id}`,
          teamId: threadTeam(routeThread),
        }
      : null;
  const routeKey = routeWorkspace?.key ?? null;
  const routeTeam = routeWorkspace?.teamId ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the workspace registry and session storage in sync with thread navigation
  useLayoutEffect(() => {
    if (routeKey !== null && (routeTeam !== null || personalEnabled))
      selectSidebarWorkspace(routeTeam);
  }, [routeKey, routeTeam, personalEnabled]);
  const activeTeam = teams.some((team) => team.id === selected)
    ? selected
    : personalEnabled
      ? null
      : (teams[0]?.id ?? null);
  return {
    enabled: !personalEnabled || teams.length > 0,
    activeTeam,
    projectVisible: (project: Project) =>
      (personalEnabled && teams.length === 0) ||
      ((personalEnabled || activeTeam !== null) && projectTeam(project) === activeTeam),
    threadVisible: (thread: Thread) =>
      (personalEnabled && teams.length === 0) ||
      ((personalEnabled || activeTeam !== null) && threadTeam(thread) === activeTeam),
    select: (teamId: TeamId | null) => {
      if (teamId !== null || personalEnabled) selectSidebarWorkspace(teamId);
    },
  };
}

export function TeamWorkspaceBar({
  activeTeam,
  select,
}: Pick<ReturnType<typeof useSidebarWorkspace>, "activeTeam" | "select">) {
  const gt = useGT();
  const teams = useWorkspaceTeams();
  const personalIcon = useClientSettings((settings) => settings.personalWorkspaceIcon);
  const directTeamWeb = useDirectTeamWeb();
  const personalEnabled =
    useClientSettings((settings) => settings.personalWorkspaceEnabled) && !directTeamWeb;
  const tabs = [
    ...(personalEnabled ? [{ id: null, name: "me", icon: personalIcon }] : []),
    ...teams,
  ];
  if (tabs.length < 2) return null;
  return (
    <div
      role="tablist"
      aria-label={gt("Workspaces", { $id: "team.workspace.tabs" })}
      className="flex gap-2 overflow-x-auto px-2 py-1.5"
    >
      {tabs.map((tab, index) => (
        <Tooltip key={tab.id ?? "me"}>
          <TooltipTrigger
            render={
              <button
                type="button"
                role="tab"
                aria-selected={activeTeam === tab.id}
                aria-label={tab.name}
                data-testid={tab.id === null ? "workspace-personal" : "workspace-team"}
                tabIndex={activeTeam === tab.id ? 0 : -1}
                className={cn(
                  "shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  activeTeam === tab.id &&
                    "ring-2 ring-primary ring-offset-1 ring-offset-background",
                )}
                onClick={() => select(tab.id)}
                onKeyDown={(event) => {
                  const offset =
                    event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
                  if (!offset && event.key !== "Home" && event.key !== "End") return;
                  event.preventDefault();
                  const next =
                    event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? tabs.length - 1
                        : (index + offset + tabs.length) % tabs.length;
                  select(tabs[next]!.id);
                  const buttons = event.currentTarget
                    .closest('[role="tablist"]')
                    ?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                  buttons?.item(next)?.focus();
                }}
              />
            }
          >
            <WorkspaceAvatar name={tab.name} icon={tab.icon} />
          </TooltipTrigger>
          <TooltipPopup>{tab.name}</TooltipPopup>
        </Tooltip>
      ))}
    </div>
  );
}
