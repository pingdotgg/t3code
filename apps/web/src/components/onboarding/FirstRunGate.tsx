import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { toastManager } from "~/components/ui/toast";
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import {
  ensureClientSettingsHydrated,
  useClientSettings,
  useClientSettingsHydrationStatus,
} from "../../hooks/useSettings";
import { completeOnboarding } from "../../onboarding/firstRun";
import { useFirstRunAgentStarterEnvironment } from "../../onboardingSurface/FirstRunAgent";
import {
  FirstRunAgentSetup,
  NoAgentFirstMessageReporter,
} from "../../onboardingSurface/NoAgentFirstRun";
import {
  asksAgainForAgent,
  readNoAgentScreenRecord,
} from "../../onboardingSurface/noAgentScreenRecord";
import { firstRunWorkspaceProjects } from "../../onboardingSurface/cueOnboarding.logic";
import { productSurface } from "../../product/productFlags";
import {
  isFirstRunWorkspaceProvenanceAuthoritative,
  isFreshFirstRunWorkspace,
  resolveFirstRunDecision,
  resolveHostedFirstRunDecision,
  transitionFirstRunGateState,
  type FirstRunGateState,
} from "../../onboarding/firstRun.logic";
import { environmentProjects } from "../../state/projects";
import { primaryServerConfigAtom, primaryServerWelcomeAtom } from "../../state/server";
import { allEnvironmentShellsBootstrappedAtom, environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import { BootSplash } from "../BootSplash";
import { Button } from "../ui/button";

/**
 * Only the boot splash renders while pending: no shell, no EventRouter (whose
 * welcome payload would otherwise navigate into a thread), no dialogs.
 */

const FIRST_RUN_DECISION_TIMEOUT_MS = 4_000;

const primaryShellLiveAtom = Atom.make((get) => {
  const serverConfig = get(primaryServerConfigAtom);
  return (
    serverConfig !== null &&
    get(environmentShell.stateValueAtom(serverConfig.environment.environmentId)).status === "live"
  );
}).pipe(Atom.withLabel("web-onboarding-primary-shell-live"));

const workspaceEvidenceLiveAtom = Atom.make((get) => {
  const environmentIds = new Set([
    ...get(environmentProjects.projectsAtom).map((project) => project.environmentId),
    ...get(environmentThreadShells.threadShellsAtom).map((thread) => thread.environmentId),
  ]);

  for (const environmentId of environmentIds) {
    if (get(environmentShell.stateValueAtom(environmentId)).status !== "live") {
      return false;
    }
  }

  return true;
}).pipe(Atom.withLabel("web-onboarding-workspace-evidence-live"));

// Subscribe only to thread count and the sole thread so populated-workspace shell updates cannot rerender the
// app root.
const threadCountAtom = Atom.make(
  (get) => get(environmentThreadShells.threadShellsAtom).length,
).pipe(Atom.withLabel("web-onboarding-thread-count"));

const SETTLED_TRUE_ATOM = Atom.make(true);
const SETTLED_ZERO_ATOM = Atom.make(0);
const SETTLED_NULL_ATOM = Atom.make(null);
const SETTLED_PROJECTS_ATOM = Atom.make<ReadonlyArray<EnvironmentProject>>(Object.freeze([]));

const environmentCatalogReadyAtom = Atom.make(
  (get) => get(environmentCatalog.catalogValueAtom).isReady,
).pipe(Atom.withLabel("web-onboarding-catalog-ready"));

interface SoleFirstRunThread {
  readonly id: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly latestRun: boolean | null;
  readonly latestUserMessageAt: string | null;
  readonly runtime: boolean | null;
}

const soleThreadAtom = Atom.make((get): SoleFirstRunThread | null => {
  const threads = get(environmentThreadShells.threadShellsAtom);
  if (threads.length !== 1) return null;
  const thread = threads[0]!;
  return {
    id: thread.id,
    projectId: thread.projectId,
    environmentId: thread.environmentId,
    latestRun: thread.latestRun === null ? null : true,
    latestUserMessageAt: thread.latestUserMessageAt === null ? null : "",
    runtime: thread.runtime === null ? null : true,
  };
}).pipe(
  Atom.withEquality(
    (previous: SoleFirstRunThread | null, next: SoleFirstRunThread | null) =>
      previous === next ||
      (previous !== null &&
        next !== null &&
        previous.id === next.id &&
        previous.projectId === next.projectId &&
        previous.environmentId === next.environmentId &&
        previous.latestRun === next.latestRun &&
        previous.latestUserMessageAt === next.latestUserMessageAt &&
        previous.runtime === next.runtime),
  ),
  Atom.withLabel("web-onboarding-sole-thread"),
);

export function FirstRunGate({
  enabled,
  hostedStatic,
  children,
}: {
  readonly enabled: boolean;
  readonly hostedStatic: boolean;
  readonly children: React.ReactNode;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const hydrationStatus = useClientSettingsHydrationStatus();
  const hydrated = hydrationStatus === "ready";
  const onboardingCompletedAt = useClientSettings((settings) => settings.onboardingCompletedAt);
  const settled =
    (!enabled && !hostedStatic) ||
    (hostedStatic && hydrated) ||
    (hydrated && onboardingCompletedAt !== null);
  // Setup opens by itself only from the home route. A direct link, such as
  // Settings, opens as asked so setup can never lock a user out of the app.
  const wizardOwnsRoute = useLocation({
    select: (location) => !settled && location.pathname === "/",
  });
  const bootstrapped = useAtomValue(
    settled ? SETTLED_TRUE_ATOM : allEnvironmentShellsBootstrappedAtom,
  );
  const environmentCatalogReady = useAtomValue(
    settled ? SETTLED_TRUE_ATOM : environmentCatalogReadyAtom,
  );
  const allProjects = useAtomValue(
    settled ? SETTLED_PROJECTS_ATOM : environmentProjects.projectsAtom,
  );
  const threadCount = useAtomValue(settled ? SETTLED_ZERO_ATOM : threadCountAtom);
  const soleThread = useAtomValue(settled ? SETTLED_NULL_ATOM : soleThreadAtom);
  const serverConfig = useAtomValue(settled ? SETTLED_NULL_ATOM : primaryServerConfigAtom);
  // Cue: the scratch project home opens for a new user is not their workspace.
  const projects = firstRunWorkspaceProjects(allProjects, {
    environmentId: serverConfig?.environment.environmentId ?? null,
    scratchWorkspaceRoot: serverConfig?.scratchWorkspaceRoot,
  });
  const serverWelcome = useAtomValue(settled ? SETTLED_NULL_ATOM : primaryServerWelcomeAtom);
  const primaryShellLive = useAtomValue(settled ? SETTLED_TRUE_ATOM : primaryShellLiveAtom);
  const workspaceEvidenceLive = useAtomValue(
    settled ? SETTLED_TRUE_ATOM : workspaceEvidenceLiveAtom,
  );
  const [gateState, setGateState] = useState<FirstRunGateState>(() => ({
    decision: settled ? "app" : "pending",
    stalled: false,
  }));
  const { decision, stalled } = gateState;
  const settingsReadFailed = hydrationStatus === "failed" || hydrationStatus === "retrying";
  // The server's sole cwd-bootstrap project/thread still counts as fresh so npx t3 users see onboarding.
  const serverCwd = serverConfig?.cwd ?? null;
  const primaryEnvironmentId = serverConfig?.environment.environmentId ?? null;
  const workspaceFresh =
    threadCount <= 1 &&
    isFreshFirstRunWorkspace({
      primaryEnvironmentId,
      serverCwd,
      bootstrapProjectId: serverWelcome?.bootstrapProjectId,
      bootstrapThreadId: serverWelcome?.bootstrapThreadId,
      bootstrapProjectCreated: serverWelcome?.bootstrapProjectCreated,
      bootstrapThreadCreated: serverWelcome?.bootstrapThreadCreated,
      projects,
      threads: soleThread === null ? [] : [soleThread],
    });

  const { decision: nextDecision, persistCompletion } = hostedStatic
    ? resolveHostedFirstRunDecision(hydrated)
    : resolveFirstRunDecision({
        enabled,
        hydrated,
        completed: onboardingCompletedAt !== null,
        bootstrapped,
        authoritative: primaryShellLive,
        workspaceAuthoritative: workspaceEvidenceLive,
        workspaceProvenanceAuthoritative: isFirstRunWorkspaceProvenanceAuthoritative({
          welcomeReceived: serverWelcome !== null,
          bootstrapStatus: serverWelcome?.bootstrapStatus ?? null,
        }),
        catalogReady: environmentCatalogReady,
        serverConfigAvailable: serverConfig !== null,
        workspaceFresh,
        projectCount: projects.length,
        threadCount,
      });

  if (hydrated) {
    const transitioned = transitionFirstRunGateState(gateState, {
      type: "evidence",
      decision: nextDecision,
    });
    if (transitioned !== gateState) setGateState(transitioned);
  }

  const warnSetupNotSaved = useEffectEvent(() =>
    toastManager.add({
      type: "warning",
      title: gt`Setup wasn't saved`,
      description: gt`Cue couldn't save that setup is finished, so you might see it again. Your projects are not affected.`,
    }),
  );

  // Cue: a new user lands in the app while it sets up OpenCode, or on
  // the no-agent screen, which also comes back on a launch after the user left
  // it without a working agent. The Welcome page stays at /welcome.
  const [noAgentScreen] = useState(readNoAgentScreenRecord);
  const installsFirstAgent =
    (decision === "wizard" ||
      (decision === "app" && enabled && asksAgainForAgent(noAgentScreen))) &&
    !hostedStatic &&
    primaryEnvironmentId !== null &&
    productSurface("onboarding") === "cue";
  const firstAgentEnvironmentId = useFirstRunAgentStarterEnvironment(
    installsFirstAgent ? primaryEnvironmentId : null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists onboarding completion to settings once the gate settles on skipping the wizard
  useEffect(() => {
    // Cue: a running first-agent setup completes onboarding itself, with its events.
    if (decision === "wizard" || !hydrated || firstAgentEnvironmentId !== null) return;
    if (persistCompletion && onboardingCompletedAt === null) {
      void completeOnboarding().catch(() => warnSetupNotSaved());
    }
  }, [decision, firstAgentEnvironmentId, hydrated, onboardingCompletedAt, persistCompletion]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timer gives up on a pending first-run decision after the timeout
  useEffect(() => {
    if (!enabled || decision !== "pending" || !hydrated) return;
    const timer = window.setTimeout(
      () => setGateState((state) => transitionFirstRunGateState(state, { type: "timeout" })),
      FIRST_RUN_DECISION_TIMEOUT_MS,
    );
    return () => window.clearTimeout(timer);
  }, [decision, enabled, hydrated]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- navigates from the home route to /welcome when the gate decides on the wizard
  useEffect(() => {
    if (decision === "wizard" && !installsFirstAgent && wizardOwnsRoute) {
      void navigate({ to: "/welcome", replace: true });
    }
  }, [decision, installsFirstAgent, navigate, wizardOwnsRoute]);

  // Cue: the first message after the no-agent screen, on whichever launch it comes.
  const firstMessageReporter =
    primaryEnvironmentId !== null && productSurface("onboarding") === "cue" ? (
      <NoAgentFirstMessageReporter environmentId={primaryEnvironmentId} />
    ) : null;
  if (settingsReadFailed) {
    return <FirstRunRecovery reason="settings" retrying={hydrationStatus === "retrying"} />;
  }
  if (firstAgentEnvironmentId !== null) {
    return (
      <>
        {firstMessageReporter}
        <FirstRunAgentSetup
          environmentId={firstAgentEnvironmentId}
          askAgain={asksAgainForAgent(noAgentScreen)}
        >
          {children}
        </FirstRunAgentSetup>
      </>
    );
  }
  if (decision === "wizard" && !wizardOwnsRoute) {
    return children;
  }
  if (decision !== "app") {
    return stalled ? <FirstRunRecovery reason="connection" /> : <BootSplash />;
  }
  return (
    <>
      {firstMessageReporter}
      {children}
    </>
  );
}

function FirstRunRecovery({
  reason,
  retrying = false,
}: {
  readonly reason: "settings" | "connection";
  readonly retrying?: boolean;
}) {
  const gt = useGT();
  const settingsReadFailed = reason === "settings";
  return (
    <main className="flex h-dvh min-h-0 items-center justify-center bg-background px-6 text-foreground">
      <div className="flex max-w-sm flex-col items-center text-center">
        <h1 className="text-lg font-semibold">
          {settingsReadFailed
            ? gt`Couldn't read your settings`
            : gt`Cue is taking too long to start`}
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {settingsReadFailed
            ? gt`Your saved settings couldn't be loaded. Try again, and restart the app if it keeps happening.`
            : gt`Cue on this computer hasn't answered yet. Reload, and if it keeps happening, restart the app.`}
        </p>
        <Button
          className="mt-5"
          size="sm"
          variant="outline"
          disabled={retrying}
          onClick={() => {
            if (settingsReadFailed) {
              void ensureClientSettingsHydrated().catch(() => undefined);
            } else {
              window.location.reload();
            }
          }}
        >
          <RefreshIcon refreshing={retrying} />
          {settingsReadFailed ? gt`Retry` : gt`Reload`}
        </Button>
      </div>
    </main>
  );
}
