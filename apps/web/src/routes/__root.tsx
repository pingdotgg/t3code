import { type ServerLifecycleWelcomePayload } from "@t3tools/contracts";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  Outlet,
  Link,
  redirect,
  createRootRoute,
  type ErrorComponentProps,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { msg, T, useGT, Var } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import {
  lazy,
  startTransition,
  Suspense,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { APP_DISPLAY_NAME, APP_VERSION } from "../branding";
import { replayPendingBootShortcuts } from "../bootComposerHandoff";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import {
  readRelayClientInstallDialogState,
  subscribeRelayClientInstallDialog,
} from "../cloud/relayClientInstallDialog";
import { useCommandPaletteMount, useCommandPaletteStore } from "../commandPaletteStore";
import { readConfirmDialogState, subscribeConfirmDialogHost } from "../confirmDialog";
import { ComposerHandleContext } from "../composerHandleContext";
import { useAddProjectToMachineStore } from "../components/addProjectToMachineStore";
import { AppSidebarLayout } from "../components/AppSidebarLayout";
import { guestShareDialogThreadAtom } from "../components/chat/guestShareDialogState";
import { ThreadContextDragGhost } from "../components/chat/ThreadContextDragGhost";
import type { ChatComposerHandle } from "../components/chat/ChatComposer";
import {
  DeferredElectronAuthHost,
  ElectronClerkBoundary,
  hasRememberedElectronClerkSession,
  isElectronClerkAuthRoute,
  preloadElectronManagedAuthShell,
  useElectronClerkActive,
} from "../components/clerk/DeferredElectronAuth";
import {
  readSshPasswordPromptQueue,
  subscribeSshPasswordPromptQueue,
} from "../components/desktop/sshPasswordPromptStore";
import { CustomSnoozeDialogHost, UseInAnotherAppDialogHost } from "../components/LazyRootDialogs";
import { mcpAppDialogRequestAtom } from "../components/mcp/useInAnotherAppDialogStore";
import { ThreadGroupDialogHost } from "../components/ThreadGroupDialog";
import { FirstRunGate } from "../components/onboarding/FirstRunGate";
import { isShellLessPage } from "../components/sidebar/mainAppLocation";
import { useThemeEditorStore } from "../components/settings/themeEditorStore";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { Button } from "../components/ui/button";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { SharedTooltipProvider } from "../components/ui/shared-tooltip";
import { AnchoredToastProvider, ToastProvider } from "../components/ui/toast";
import { isElectron } from "../env";
import { useClientSettings } from "../hooks/useSettings";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKeyFromPath,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useUiStateStore } from "../uiStateStore";
import { resolveInitialServerAuthGateState } from "../environments/primary";
import { GUEST_PAGE_PATH } from "../guestPage";
import { hasHostedPairingRequest, isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { useAtomValue } from "@effect/atom-react";
import { primaryServerConfigAtom, primaryServerWelcomeAtom } from "../state/server";
import { readProject } from "../state/entities";
import { threadHandoffDialogThreadAtom } from "../state/threadHandoff";
import { threadWorkspaceDialogAtom } from "../state/threadWorkspace";
import { closeAllThreadPopouts, useThreadPopoutStore } from "../threadPopoutStore";
import {
  readWorktreeLayoutApprovalState,
  subscribeWorktreeLayoutApprovalHost,
} from "../worktreeLayoutApproval";

import { getDesktopSnapShotBridge } from "../lib/desktopSnapShot";
import { isChunkLoadError } from "../lib/chunkReloadGuard";
import { shouldResumeSnapShotSetupOnStartup } from "../lib/snapShotSetupResume";

const LazyCommandPalette = lazy(() =>
  import("../components/CommandPalette").then((module) => ({ default: module.CommandPalette })),
);
const LazyGuestShareDialogHost = lazy(() =>
  import("../components/chat/GuestShareControls").then((module) => ({
    default: module.GuestShareDialogHost,
  })),
);
const LazyThreadWorkspaceDialogHost = lazy(() =>
  import("../components/chat/ThreadWorkspaceDialog").then((module) => ({
    default: module.ThreadWorkspaceDialogHost,
  })),
);
const LazyThreadHandoffDialogHost = lazy(() =>
  import("../components/chat/ThreadHandoffDialog").then((module) => ({
    default: module.ThreadHandoffDialogHost,
  })),
);
const LazyThreadPopoutHost = lazy(() =>
  import("../components/ThreadPopoutHost").then((module) => ({
    default: module.ThreadPopoutHost,
  })),
);
const LazyAddProjectToMachineDialogHost = lazy(() =>
  import("../components/AddProjectToMachineDialog").then((module) => ({
    default: module.AddProjectToMachineDialogHost,
  })),
);
const LazyConfirmDialogHost = lazy(() =>
  import("../components/ConfirmDialogHost").then((module) => ({
    default: module.ConfirmDialogHost,
  })),
);
const LazyWorktreeLayoutApprovalDialogHost = lazy(() =>
  import("../components/WorktreeLayoutApprovalDialogHost").then((module) => ({
    default: module.WorktreeLayoutApprovalDialogHost,
  })),
);
const LazyDevReplayHost = lazy(() =>
  import("../components/DevReplayHost").then((module) => ({ default: module.DevReplayHost })),
);
const LazyConnectOnboardingDialog = lazy(() =>
  import("../components/cloud/ConnectOnboardingDialog").then((module) => ({
    default: module.ConnectOnboardingDialog,
  })),
);
const LazyRelayClientInstallDialog = lazy(() =>
  import("../components/cloud/RelayClientInstallDialog").then((module) => ({
    default: module.RelayClientInstallDialog,
  })),
);
const LazySshPasswordPromptDialog = lazy(() =>
  import("../components/desktop/SshPasswordPromptDialog").then((module) => ({
    default: module.SshPasswordPromptDialog,
  })),
);
const LazySnapShotCoordinator = lazy(() =>
  import("../components/desktop/SnapShotCoordinator").then((module) => ({
    default: module.SnapShotCoordinator,
  })),
);
const LazyDesktopAppActivationCoordinator = lazy(() =>
  import("../components/desktop/DesktopAppActivationCoordinator").then((module) => ({
    default: module.DesktopAppActivationCoordinator,
  })),
);
const LazyDesktopWebLinkCoordinator = lazy(() =>
  import("../components/desktop/DesktopWebLinkCoordinator").then((module) => ({
    default: module.DesktopWebLinkCoordinator,
  })),
);
const LazyRunningThreadKeepAlive = lazy(() =>
  import("../components/desktop/RunningThreadKeepAlive").then((module) => ({
    default: module.RunningThreadKeepAlive,
  })),
);
const LazyReopenClosedViewShortcut = lazy(() =>
  import("../components/ReopenClosedViewShortcut").then((module) => ({
    default: module.ReopenClosedViewShortcut,
  })),
);
const LazyProjectCloneToastCoordinator = lazy(() =>
  import("../components/ProjectCloneToastCoordinator").then((module) => ({
    default: module.ProjectCloneToastCoordinator,
  })),
);
const LazyConnectDeviceApprovalCoordinator = lazy(() =>
  import("../components/ConnectDeviceApprovalCoordinator").then((module) => ({
    default: module.ConnectDeviceApprovalCoordinator,
  })),
);
const LazyChatGptWelcomeCoordinator = lazy(() =>
  import("../components/settings/ChatGptWelcomeCoordinator").then((module) => ({
    default: module.ChatGptWelcomeCoordinator,
  })),
);
const LazyHostedPromptLinkLandingGate = lazy(() =>
  import("../components/promptLinks/HostedPromptLinkLanding").then(
    ({ useHostedPromptLinkLanding }) => {
      function HostedPromptLinkLandingGate({ children }: { readonly children: ReactNode }) {
        const landing = useHostedPromptLinkLanding(true);
        return landing !== null ? landing : children;
      }
      return { default: HostedPromptLinkLandingGate };
    },
  ),
);
const LazyThemeEditorHost = lazy(() =>
  import("../components/settings/ThemeEditorHost").then((module) => ({
    default: module.ThemeEditorHost,
  })),
);

let electronBackgroundBootstrapScheduled = false;

function startClientTracingDeferred(): void {
  void import("../observability/clientTracing")
    .then((module) => module.configureClientTracing())
    .catch(() => undefined);
}

function startElectronBackgroundBootstrapDeferred(): void {
  if (electronBackgroundBootstrapScheduled) return;
  electronBackgroundBootstrapScheduled = true;
  const run = () => {
    void resolveInitialServerAuthGateState().catch(() => undefined);
    startClientTracingDeferred();
  };
  if (typeof window !== "undefined") {
    window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(run, { timeout: 2_000 });
      } else {
        run();
      }
    }, 2_000);
    return;
  }
  run();
}

export const Route = createRootRoute({
  beforeLoad: async ({ location }) => {
    // Guest links open on the owner's tunnel host in a browser with no T3 session, and must
    // not trigger pairing or an environment connection.
    if (location.pathname === GUEST_PAGE_PATH) {
      return {
        authGateState: {
          status: "guest",
        } as const,
      };
    }

    if (location.pathname === "/pair" && hasHostedPairingRequest(new URL(window.location.href))) {
      return {
        authGateState: {
          status: "hosted-pairing",
        } as const,
      };
    }

    if (isLocalEnvironmentDisabled() || isHostedStaticApp(new URL(window.location.href))) {
      if (
        isElectron &&
        (hasRememberedElectronClerkSession() || isElectronClerkAuthRoute(location.pathname))
      ) {
        await preloadElectronManagedAuthShell();
      }
      return {
        authGateState: {
          status: "hosted-static",
        } as const,
      };
    }

    if (isElectron) {
      // Desktop authenticates its local backend with desktopBridge's bearer token, so mount
      // React immediately while auth bootstrap and tracing settle past initial interaction.
      startElectronBackgroundBootstrapDeferred();
      if (
        getDesktopSnapShotBridge() &&
        shouldResumeSnapShotSetupOnStartup() &&
        location.pathname !== "/settings/snap-shot"
      ) {
        throw redirect({ to: "/settings/snap-shot", replace: true });
      }
      if (hasRememberedElectronClerkSession() || isElectronClerkAuthRoute(location.pathname)) {
        await preloadElectronManagedAuthShell();
      }
      return {
        authGateState: {
          status: "authenticated",
        } as const,
      };
    }

    const authGateState = await resolveInitialServerAuthGateState();
    if (authGateState.status === "authenticated") {
      // Idempotent, so every navigation can ask for it.
      startClientTracingDeferred();
    }
    if (
      authGateState.status === "authenticated" &&
      getDesktopSnapShotBridge() &&
      shouldResumeSnapShotSetupOnStartup() &&
      location.pathname !== "/settings/snap-shot"
    ) {
      throw redirect({ to: "/settings/snap-shot", replace: true });
    }
    return {
      authGateState,
    };
  },
  component: RootRouteView,
  errorComponent: RootRouteErrorView,
  notFoundComponent: RootRouteNotFoundView,
  head: () => ({
    meta: [{ name: "title", content: APP_DISPLAY_NAME }],
  }),
});

function RootRouteNotFoundView() {
  return (
    <main className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6">
      <div className="flex max-w-sm flex-col items-center gap-4 text-center">
        <h1 className="text-lg font-medium text-foreground">
          <T>Page not found</T>
        </h1>
        <p className="text-sm text-muted-foreground">
          <T>
            This link doesn't point to a page in <Var>{APP_DISPLAY_NAME}</Var>. Go home to choose a
            project or start a thread.
          </T>
        </p>
        <Button render={<Link to="/" replace />}>
          <T>Go home</T>
        </Button>
      </div>
    </main>
  );
}

function RootRouteView() {
  // Above every branch: app services raise toasts for the whole page, so the surface they write to
  // must not unmount when the root switches branches (for example /welcome to the app shell).
  return (
    <ToastProvider>
      <AnchoredToastProvider>
        {/* One tooltip for every trigger in the app: mounting a tooltip per trigger made opening a
            thread, panel or message pay for tooltips nobody hovers. */}
        <SharedTooltipProvider>
          <DeferredElectronAuthHost />
          <RootRouteBranch />
        </SharedTooltipProvider>
      </AnchoredToastProvider>
    </ToastProvider>
  );
}

function RootRouteBranch() {
  const pathname = useLocation({ select: (location) => location.pathname });
  const { authGateState } = Route.useRouteContext();
  const primaryEnvironmentAuthenticated = authGateState.status === "authenticated";
  // A sync IPC read; the setting only changes across a relaunch.
  const [localEnvironmentDisabled] = useState(isLocalEnvironmentDisabled);
  // Once true, stays true: a visit to /welcome means the bootstrap already chose a route.
  const [returningFromWelcome, setReturningFromWelcome] = useState(pathname === "/welcome");
  if (pathname === "/welcome" && !returningFromWelcome) setReturningFromWelcome(true);

  if (isShellLessPage(pathname)) return <Outlet />;

  if (pathname === "/connect" || pathname === "/connect-agent" || pathname === "/approve-agent") {
    return (
      <ElectronClerkBoundary>
        <Outlet />
      </ElectronClerkBoundary>
    );
  }

  const isWelcome = pathname === "/welcome";
  if (authGateState.status !== "authenticated" && authGateState.status !== "hosted-static") {
    return <Outlet />;
  }

  // Settings can reopen /welcome mid-session, so it mounts everything the app does except the
  // first-run gate and the event router, whose first navigation would leave the page.
  const appHosts = (
    <>
      <DeferredRootHosts>
        {/* Pairing links confirm through ConfirmDialogHost, so this mounts alongside it. */}
        {primaryEnvironmentAuthenticated || localEnvironmentDisabled ? (
          <LazyDesktopWebLinkCoordinator />
        ) : null}
        {isElectron ? <LazyRunningThreadKeepAlive /> : null}
        <LazySnapShotCoordinator />
        <LazyReopenClosedViewShortcut />
        <LazyProjectCloneToastCoordinator />
        <LazyConnectDeviceApprovalCoordinator />
        {import.meta.env.DEV && primaryEnvironmentAuthenticated ? <LazyDevReplayHost /> : null}
      </DeferredRootHosts>
      <DeferredConfirmDialogHost />
      <DeferredWorktreeLayoutApprovalDialogHost />
      <DeferredRelayClientInstallDialogHost />
      <DeferredSshPasswordPromptDialogHost />
      <CustomSnoozeDialogHost />
      <ThreadGroupDialogHost />
      <DeferredGuestShareDialogHost />
      <DeferredThreadHandoffDialogHost />
      <DeferredThreadWorkspaceDialogHost />
      <DeferredAddProjectToMachineDialogHost />
      <DeferredUseInAnotherAppDialogHost />
      <DeferredConnectOnboardingDialogHost isWelcome={isWelcome} />
    </>
  );
  const appShell = (
    <CommandPaletteShell>
      {/* Setup starts with an empty workspace, so the Welcome page has no thread list. */}
      <AppSidebarLayout showSidebar={!isWelcome}>
        {isWelcome ? (
          <ElectronClerkBoundary>
            <Outlet />
          </ElectronClerkBoundary>
        ) : (
          <Outlet />
        )}
        <DeferredThreadPopoutHost />
      </AppSidebarLayout>
    </CommandPaletteShell>
  );

  const branchContent = (
    <>
      <DeferredRootHosts>
        <LazyChatGptWelcomeCoordinator />
        {/* Outside the Welcome/app branch: leaving Welcome remounts that subtree, which would drop
            an activation in flight, such as the one that opens a project from Welcome. */}
        {primaryEnvironmentAuthenticated || localEnvironmentDisabled ? (
          <LazyDesktopAppActivationCoordinator />
        ) : null}
      </DeferredRootHosts>
      {isWelcome ? (
        <>
          {appHosts}
          {appShell}
        </>
      ) : (
        <FirstRunGate
          enabled={primaryEnvironmentAuthenticated}
          hostedStatic={authGateState.status === "hosted-static"}
        >
          {appHosts}
          {primaryEnvironmentAuthenticated ? (
            <EventRouter skipInitialBootstrapNavigation={returningFromWelcome} />
          ) : null}
          {appShell}
        </FirstRunGate>
      )}
      {/* Above both shells and the router, so drafts survive navigation, including to /welcome. */}
      <DeferredThemeEditorHost />
    </>
  );

  if (authGateState.status === "hosted-static") {
    // Handle hosted prompt links before onboarding redirects lose them.
    return (
      <Suspense fallback={null}>
        <LazyHostedPromptLinkLandingGate>{branchContent}</LazyHostedPromptLinkLandingGate>
      </Suspense>
    );
  }

  return branchContent;
}

/**
 * Keeps ComposerHandleContext and the workspace shell mounted permanently while lazy-loading
 * the heavy CommandPalette dialog bundle strictly on demand when first opened.
 */
function CommandPaletteShell({ children }: { readonly children: ReactNode }) {
  useCommandPaletteMount();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replays global shortcuts pressed during the pre-hydration boot hero once the palette and shell listeners are mounted
  useEffect(() => {
    replayPendingBootShortcuts();
  }, []);
  const open = useCommandPaletteStore((state) => state.open);
  const composerHandleRef = useRef<ChatComposerHandle | null>(null);
  // Once opened, keep the dialog mounted so close transitions and finalFocus run cleanly.
  const [hasOpened, setHasOpened] = useState(open);
  if (open && !hasOpened) setHasOpened(true);

  return (
    <ComposerHandleContext value={composerHandleRef}>
      <ThreadContextDragGhost />
      <div className="contents" inert={open}>
        {children}
      </div>
      {hasOpened ? (
        <Suspense fallback={null}>
          <LazyCommandPalette>{null}</LazyCommandPalette>
        </Suspense>
      ) : null}
    </ComposerHandleContext>
  );
}

const getFalse = () => false;
const isConfirmDialogActive = () => readConfirmDialogState().status !== "idle";
const hasWorktreeLayoutApprovalRequest = () => readWorktreeLayoutApprovalState().request !== null;
const isRelayClientInstallDialogActive = () =>
  readRelayClientInstallDialogState().status !== "idle";
const hasSshPasswordPrompt = () => readSshPasswordPromptQueue().length > 0;

function DeferredConfirmDialogHost() {
  const active = useSyncExternalStore(subscribeConfirmDialogHost, isConfirmDialogActive, getFalse);
  if (!active) return null;
  return (
    <Suspense fallback={null}>
      <LazyConfirmDialogHost />
    </Suspense>
  );
}

function DeferredWorktreeLayoutApprovalDialogHost() {
  const hasRequest = useSyncExternalStore(
    subscribeWorktreeLayoutApprovalHost,
    hasWorktreeLayoutApprovalRequest,
    getFalse,
  );
  if (!hasRequest) return null;
  return (
    <Suspense fallback={null}>
      <LazyWorktreeLayoutApprovalDialogHost />
    </Suspense>
  );
}

function DeferredRelayClientInstallDialogHost() {
  const active = useSyncExternalStore(
    subscribeRelayClientInstallDialog,
    isRelayClientInstallDialogActive,
    getFalse,
  );
  if (!active) return null;
  return (
    <Suspense fallback={null}>
      <LazyRelayClientInstallDialog />
    </Suspense>
  );
}

function DeferredSshPasswordPromptDialogHost() {
  const hasPrompt = useSyncExternalStore(
    subscribeSshPasswordPromptQueue,
    hasSshPasswordPrompt,
    getFalse,
  );
  if (!hasPrompt) return null;
  return (
    <Suspense fallback={null}>
      <LazySshPasswordPromptDialog />
    </Suspense>
  );
}

function DeferredGuestShareDialogHost() {
  const hasThread = useAtomValue(guestShareDialogThreadAtom) !== null;
  if (!hasThread) return null;
  return (
    <Suspense fallback={null}>
      <LazyGuestShareDialogHost />
    </Suspense>
  );
}

function DeferredThreadHandoffDialogHost() {
  const hasThread = useAtomValue(threadHandoffDialogThreadAtom) !== null;
  if (!hasThread) return null;
  return (
    <Suspense fallback={null}>
      <LazyThreadHandoffDialogHost />
    </Suspense>
  );
}

function DeferredThreadPopoutHost() {
  const hasPopouts = useThreadPopoutStore((state) => state.popouts.length > 0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the native windows when a route without the app shell, such as /connect, unmounts this host
  useEffect(() => closeAllThreadPopouts, []);
  if (!hasPopouts) return null;
  return (
    <Suspense fallback={null}>
      <LazyThreadPopoutHost />
    </Suspense>
  );
}

function DeferredThreadWorkspaceDialogHost() {
  const hasRequest = useAtomValue(threadWorkspaceDialogAtom) !== null;
  if (!hasRequest) return null;
  return (
    <Suspense fallback={null}>
      <LazyThreadWorkspaceDialogHost />
    </Suspense>
  );
}

function DeferredAddProjectToMachineDialogHost() {
  const hasRequest = useAddProjectToMachineStore((state) => state.request !== null);
  if (!hasRequest) return null;
  return (
    <Suspense fallback={null}>
      <LazyAddProjectToMachineDialogHost />
    </Suspense>
  );
}

function DeferredUseInAnotherAppDialogHost() {
  const hasRequest = useAtomValue(mcpAppDialogRequestAtom) !== null;
  if (!hasRequest) return null;
  return (
    <ElectronClerkBoundary>
      <UseInAnotherAppDialogHost />
    </ElectronClerkBoundary>
  );
}

function DeferredConnectOnboardingDialogHost({ isWelcome }: { readonly isWelcome: boolean }) {
  const electronClerkActive = useElectronClerkActive();
  if (!hasCloudPublicConfig()) return null;
  if (isElectron) {
    if (!isWelcome && !electronClerkActive) return null;
    return (
      <ElectronClerkBoundary>
        <Suspense fallback={null}>
          <LazyConnectOnboardingDialog />
        </Suspense>
      </ElectronClerkBoundary>
    );
  }
  return (
    <DeferredRootHosts delayMs={2_200}>
      <LazyConnectOnboardingDialog />
    </DeferredRootHosts>
  );
}

function DeferredThemeEditorHost() {
  const hasSession = useThemeEditorStore((store) => store.session !== null);
  if (!hasSession) return null;
  return (
    <Suspense fallback={null}>
      <LazyThemeEditorHost />
    </Suspense>
  );
}

/** Yields non-critical dialog and coordinator hosts past the first paint and first interaction. */
function DeferredRootHosts({
  children,
  delayMs = 1_600,
}: {
  readonly children: ReactNode;
  readonly delayMs?: number;
}) {
  const [ready, setReady] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- defers non-visual root dialog/coordinator mounts until after initial paint and idle settlement
  useEffect(() => {
    let timerId: number | null = null;
    let idleId: number | null = null;
    const frameId = window.requestAnimationFrame(() => {
      timerId = window.setTimeout(() => {
        const markReady = () => startTransition(() => setReady(true));
        if (typeof window.requestIdleCallback === "function") {
          idleId = window.requestIdleCallback(markReady, { timeout: 1_500 });
        } else {
          markReady();
        }
      }, delayMs);
    });
    return () => {
      window.cancelAnimationFrame(frameId);
      if (timerId !== null) window.clearTimeout(timerId);
      if (idleId !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [delayMs]);
  return ready ? <Suspense fallback={null}>{children}</Suspense> : null;
}

function RootRouteErrorView({ error }: ErrorComponentProps) {
  const router = useRouter();
  const gt = useGT();
  const message = errorMessage(error) ?? gt`An unexpected router error occurred.`;
  // Router pathname rather than window.location: desktop uses hash history, where the window path is always "/".
  const pathname = useLocation({ select: (location) => location.pathname });
  const report = errorReport(error, pathname);
  const restoreBundledFrontend = window.desktopBridge?.isCustomFrontend?.()
    ? window.desktopBridge.restoreBundledFrontend
    : undefined;

  return (
    <StandalonePage>
      <StandalonePageHeader title={gt`Something went wrong.`} description={message} />

      <div className="mt-5 flex flex-wrap gap-2">
        <Button
          size="sm"
          onClick={() =>
            isChunkLoadError(error) ? window.location.reload() : void router.invalidate()
          }
        >
          <T>Try again</T>
        </Button>
        <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
          <T>Reload app</T>
        </Button>
        {restoreBundledFrontend ? (
          <Button size="sm" variant="outline" onClick={() => void restoreBundledFrontend()}>
            <T>Use bundled frontend</T>
          </Button>
        ) : null}
        <CopyErrorButton report={report} />
      </div>

      <div className="mt-5 overflow-hidden rounded-lg border border-border/70 bg-background/55">
        <p className="px-3 py-1.5 text-xs font-medium text-muted-foreground">
          <T>Error report</T>
        </p>
        <pre className="max-h-64 overflow-auto border-t border-border/70 bg-background/80 px-3 py-2 text-xs whitespace-pre-wrap text-foreground/85">
          {report}
        </pre>
      </div>
    </StandalonePage>
  );
}

function CopyErrorButton({ report }: { report: string }) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "error-report",
      unavailableMessage: msg("Clipboard API is unavailable while copying error-report."),
      failureMessage: msg("Failed to copy error-report to the clipboard."),
    },
  });
  const gt = useGT();

  return (
    <Button size="sm" variant="outline" onClick={() => copyToClipboard(report)}>
      {isCopied ? <CheckIcon className="text-success" /> : <CopyIcon />}
      {isCopied ? gt`Copied` : gt`Copy error`}
    </Button>
  );
}

function errorMessage(error: unknown): string | null {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return null;
}

function errorDetails(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }

  if (typeof error === "string") {
    return error;
  }

  try {
    return JSON.stringify(error, null, 2);
  } catch {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- error report pasted into bug reports
    return "No additional error details are available.";
  }
}

const MAX_ERROR_CAUSE_DEPTH = 5;

// Use only pathname to keep query tokens off the clipboard.
function errorReport(error: unknown, pathname: string): string {
  const lines = [
    `${APP_DISPLAY_NAME} ${APP_VERSION}`,
    `Path: ${pathname}`,
    `Time: ${new Date().toISOString()}`,
    "",
    errorDetails(error),
  ];
  let cause = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; cause !== undefined && depth < MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    lines.push("", "Caused by:", errorDetails(cause));
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return lines.join("\n");
}

function EventRouter({
  skipInitialBootstrapNavigation,
}: {
  readonly skipInitialBootstrapNavigation: boolean;
}) {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const serverConfig = useAtomValue(primaryServerConfigAtom);
  const serverWelcome = useAtomValue(primaryServerWelcomeAtom);
  const readPathname = useEffectEvent(() => pathname);
  const handledBootstrapThreadIdRef = useRef<string | null>(null);
  const skipInitialBootstrapNavigationRef = useRef(skipInitialBootstrapNavigation);

  const handleWelcome = useEffectEvent((payload: ServerLifecycleWelcomePayload | null) => {
    if (!payload) return;

    void (async () => {
      if (!payload.bootstrapProjectId || !payload.bootstrapThreadId) {
        return;
      }
      const bootstrapProject = readProject(
        scopeProjectRef(payload.environment.environmentId, payload.bootstrapProjectId),
      );
      const bootstrapProjectKey =
        (bootstrapProject
          ? deriveLogicalProjectKeyFromSettings(bootstrapProject, projectGroupingSettings)
          : null) ??
        (serverConfig?.cwd
          ? derivePhysicalProjectKeyFromPath(payload.environment.environmentId, serverConfig.cwd)
          : null) ??
        scopedProjectKey(
          scopeProjectRef(payload.environment.environmentId, payload.bootstrapProjectId),
        );
      useUiStateStore.getState().setProjectExpanded(bootstrapProjectKey, true);

      if (readPathname() !== "/") {
        return;
      }
      if (skipInitialBootstrapNavigationRef.current) {
        skipInitialBootstrapNavigationRef.current = false;
        handledBootstrapThreadIdRef.current = payload.bootstrapThreadId;
        return;
      }
      if (handledBootstrapThreadIdRef.current === payload.bootstrapThreadId) {
        return;
      }
      await navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: payload.environment.environmentId,
          threadId: payload.bootstrapThreadId,
        },
        replace: true,
      });
      handledBootstrapThreadIdRef.current = payload.bootstrapThreadId;
    })().catch(() => undefined);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expands the bootstrap project in the UI store and navigates the router on a server welcome
  useEffect(() => {
    handleWelcome(serverWelcome);
  }, [serverWelcome]);

  return null;
}
