import { workspaceAreaProps } from "../lib/workspaceFocus";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { deadlineAfter } from "@t3tools/client-runtime/clock";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { isElectron } from "../env";
import { BlankWorkspacePage } from "../components/BlankWorkspacePage";
import { HostedEmptyState } from "../components/HostedEmptyState";
import { NoProjectsHero } from "../components/NoProjectsHero";
import {
  describeWorkspaceWaiting,
  sortScopedProjectsForSidebar,
} from "../components/Sidebar.logic";
import { Button } from "../components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { useDeadlinePassed } from "../hooks/useDeadline";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useScratchProject } from "../hooks/useScratchProject";
import { useClientSettings } from "../hooks/useSettings";
import { openScratchHomeDraft, resolveHomeWithoutDraft } from "../scratchHomeDraft";
import { newThreadStartsWithoutProject } from "../sidebarProjects/SidebarThreadsSection";
import {
  readProject,
  useAllEnvironmentShellsBootstrapped,
  useProjects,
  useVisibleThreadShells,
  useWorkspaceKnown,
  useWorkspaceDelivery,
  useWorkspaceSettled,
} from "../state/entities";
import type { WaitingWorkspaceEnvironment } from "../state/workspace";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironment,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { expectsPrimaryEnvironment, useEnvironmentShellHasSnapshot } from "../state/shell";

const PRIMARY_STARTUP_TIMEOUT_MS = 5_000;

function ChatIndexRouteView() {
  const { authGateState } = Route.useRouteContext();
  const { environments, isReady } = useEnvironments();

  if (authGateState.status === "hosted-static") {
    if (!isReady) return null;
    if (environments.length === 0) return <HostedEmptyState />;
  }

  return <IndexDraftLanding />;
}

function IndexDraftLanding() {
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const workspaceKnown = useWorkspaceKnown();
  const workspaceSettled = useWorkspaceSettled();
  const workspaceDelivery = useWorkspaceDelivery();
  const primary = usePrimaryEnvironment();
  const primaryHasSnapshot = useEnvironmentShellHasSnapshot(primary?.environmentId ?? null);
  const connected = useConnectedEnvironmentIds();
  const handleNewThread = useNewThreadHandler();
  const { scratchEnvironmentId, openScratchProject } = useScratchProject();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const startsWithoutProject = newThreadStartsWithoutProject(
    useClientSettings((settings) => settings.boringSidebarEnabled),
  );
  // Cue: the scratch project is not known before its environment's
  // server config, so choosing between the most recent project and a chat
  // without a project waits for it. Cached shells are enough for that choice,
  // and the wait ends at the first-load deadline.
  const projectsKnown = startsWithoutProject ? workspaceKnown : bootstrapped;
  const router = useRouter();
  // Read at effect time; this page can stay mounted while the router is already navigating away.
  const isStillOnIndex = useEffectEvent(() => router.state.location.pathname === "/");
  const startingRef = useRef(false);
  // The project draft starts once per attempt; Retry asks for a new attempt.
  const startedAttemptRef = useRef<number | null>(null);
  const mountedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount so an async draft start never updates an unmounted route
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [startState, setStartState] = useState({
    failed: false,
    scratchFailed: false,
    retryRequest: 0,
  });

  // A linked machine's cache can beat primary discovery. Bound the wait in case
  // discovery fails before the primary even has a connection state.
  const [deadline] = useState(() => deadlineAfter(PRIMARY_STARTUP_TIMEOUT_MS));
  const phase = primary?.connection.phase ?? "available";
  const starting = phase === "available" || phase === "connecting";
  const waitingForPrimary =
    !bootstrapped &&
    !primaryHasSnapshot &&
    (starting || phase === "connected") &&
    expectsPrimaryEnvironment();
  const timedOut = useDeadlinePassed(waitingForPrimary ? deadline : null);
  const primaryPending = waitingForPrimary && !timedOut;

  const recentProjects = sortScopedProjectsForSidebar(
    projects.filter((project) => project.archivedAt == null),
    threads,
    "updated_at",
  );
  // Keep the primary's cached projects usable while it connects. If every
  // machine is offline, preserve the existing recency order.
  const availableProject = recentProjects.find(
    (project) =>
      connected.includes(project.environmentId) ||
      (starting && project.environmentId === primary?.environmentId),
  );
  const mostRecentProject =
    !projectsKnown || primaryPending ? null : (availableProject ?? recentProjects[0] ?? null);
  // Cue: with no projects yet, home is a chat without a project, the
  // draft New thread opens, instead of upstream's "add a project" hero.
  const scratchTarget =
    projectsKnown &&
    !primaryPending &&
    mostRecentProject === null &&
    startsWithoutProject &&
    !startState.scratchFailed
      ? scratchEnvironmentId(primaryEnvironmentId)
      : null;
  const attempt = startState.retryRequest;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts a draft thread in the most recent project and navigates to it while still on the index
  useEffect(() => {
    // Starting a draft after the user has left would replace the page they picked.
    if (startingRef.current || !isStillOnIndex()) {
      return;
    }
    if (mostRecentProject === null) {
      if (scratchTarget === null) return;
      startingRef.current = true;
      // The scratch project lands in the store before this resolves, so the
      // effect reruns with it as the most recent project; startingRef holds it off.
      void openScratchHomeDraft({
        openScratchProject: () => openScratchProject(scratchTarget),
        isStillHome: () => mountedRef.current && isStillOnIndex(),
        openDraft: (project) =>
          handleNewThread(scopeProjectRef(project.environmentId, project.id), {
            replace: true,
          }),
      })
        .then((outcome) => {
          if (outcome === "opened") return;
          startingRef.current = false;
          if (outcome === "failed") {
            setStartState((state) => ({ ...state, scratchFailed: true }));
          }
        })
        .catch(() => {
          startingRef.current = false;
          setStartState((state) => ({ ...state, scratchFailed: true }));
        });
      return;
    }
    if (startedAttemptRef.current === attempt) return;
    const projectRef = scopeProjectRef(mostRecentProject.environmentId, mostRecentProject.id);
    if (readProject(projectRef) === null) {
      return;
    }
    startingRef.current = true;
    startedAttemptRef.current = attempt;
    void handleNewThread(projectRef, { replace: true })
      .then((opened) => {
        if (opened === null) {
          startingRef.current = false;
          setStartState((state) => ({ ...state, retryRequest: state.retryRequest + 1 }));
        }
      })
      .catch(() => {
        startingRef.current = false;
        setStartState((state) => ({ ...state, failed: true }));
      });
  }, [attempt, handleNewThread, mostRecentProject, openScratchProject, scratchTarget]);

  // Upstream renders nothing while it waits.
  const pending = startsWithoutProject ? <BlankWorkspacePage /> : null;
  if (!projectsKnown || primaryPending) {
    return pending;
  }
  if (mostRecentProject !== null) {
    return startState.failed ? (
      <DraftStartError
        onRetry={() => {
          setStartState((state) => ({
            ...state,
            failed: false,
            retryRequest: state.retryRequest + 1,
          }));
        }}
      />
    ) : (
      pending
    );
  }
  if (scratchTarget !== null) {
    return <BlankWorkspacePage />;
  }
  // Cue: the scratch environment offers a chat once it connects.
  switch (
    resolveHomeWithoutDraft({
      startsWithoutProject,
      workspaceSettled,
      workspaceDelivered: workspaceDelivery.delivered,
    })
  ) {
    case "pending":
      return <BlankWorkspacePage />;
    case "waiting":
      return <HomeWaiting waitingOn={workspaceDelivery.waitingOn} />;
    case "hero":
      // Without a chat to open (no environment offers one, or opening it failed), the hero offers both ways in.
      return <NoProjectsHero />;
  }
}

function HomeWaiting({
  waitingOn,
}: {
  readonly waitingOn: ReadonlyArray<WaitingWorkspaceEnvironment>;
}) {
  const gt = useGT();
  const { text, unreachable } = describeWorkspaceWaiting(waitingOn, gt);
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <Empty className="flex-1">
        <EmptyHeader className="max-w-md">
          <EmptyDescription>{text}</EmptyDescription>
          {unreachable ? (
            <div className="mt-5 flex justify-center">
              <Button render={<Link to="/settings/connections" />} size="sm" variant="outline">
                {gt`Check Connections`}
              </Button>
            </div>
          ) : null}
        </EmptyHeader>
      </Empty>
    </SidebarInset>
  );
}

function DraftStartError({ onRetry }: { readonly onRetry: () => void }) {
  const gt = useGT();
  const contentArea = workspaceAreaProps("home", 1, gt({ context: "the home screen" })`Home`);
  return (
    <SidebarInset
      {...contentArea}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <Empty className="flex-1">
        <EmptyHeader className="max-w-md">
          <EmptyTitle>
            <T>Couldn’t start a new thread</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>The project is still available. Try opening the draft again.</T>
          </EmptyDescription>
          <div className="mt-5 flex justify-center">
            <Button size="sm" onClick={onRetry}>
              <RefreshIcon size="md" />
              <T>Try again</T>
            </Button>
          </div>
        </EmptyHeader>
      </Empty>
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/")({
  component: ChatIndexRouteView,
});
