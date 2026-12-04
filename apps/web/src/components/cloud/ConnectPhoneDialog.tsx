import { useAuth, useClerk, useUser } from "@clerk/react";
import { useAtomValue } from "@effect/atom-react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  formatClerkAccountLabel,
  isConnectedMobileClientSession,
  readClerkAuthMethodLabel,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthRelayReadScope,
  AuthStandardClientScopes,
  connectReachabilityHelpUrl,
  resolveEnvironmentMachineKind,
  type AdvertisedEndpoint,
  type AuthPairingCredentialResult,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  RefreshCwIcon,
  SmartphoneIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { MOBILE_APP_URL } from "~/branding";
import { checkReachability } from "~/cloud/linkEnvironmentAtoms";
import { useManagedTunnelUsage } from "~/cloud/managedRelayState";
import {
  closeConnectPhone,
  connectPhoneDialogAtom,
  pauseConnectPhoneForSignIn,
  resumeConnectPhoneAfterSignIn,
} from "~/cloud/phoneConnectFlow";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { useCloudLinkController } from "~/cloud/useCloudLinkController";
import { useT3ConnectTurnOn } from "~/cloud/useT3ConnectTurnOn";
import { requestConfirmDialog } from "~/confirmDialog";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNowSecond } from "~/hooks/useNowSecond";
import { isHostedStaticApp } from "~/hostedPairing";
import { m as resolveMessage } from "~/i18n/messages";
import { isLocalEnvironmentDisabled } from "~/localEnvironment";
import { authEnvironment } from "~/state/auth";
import {
  desktopNetworkAccessStateAtom,
  refreshDesktopNetworkAccessState,
} from "~/state/desktopNetworkAccess";
import {
  type EnvironmentPresentation,
  usePrimaryEnvironmentId,
  useRelayEnvironmentDiscovery,
} from "~/state/environments";
import { useManagedPolicy } from "~/state/managedPolicy";
import { useEnvironmentQuery } from "~/state/query";
import { relayEnvironmentDiscovery } from "~/state/relay";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentSessionState,
} from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatExpiresInLabel } from "~/timestampFormat";
import { useUiStateStore } from "~/uiStateStore";
import { CommandBlock } from "../CommandBlock";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { AndroidIcon, AppleIcon } from "../Icons";
import { InstallT3Commands } from "../InstallT3Commands";
import { retryClerkLoad, useClerkLoadFailed } from "../clerk/clerkLoadFailure";
import { useT3ConnectAccountPage } from "../clerk/T3ConnectAccountPages";
import {
  ensurePhoneSignInDismissalWatch,
  stopPhoneSignInDismissalWatch,
  useT3ConnectAuthPrompt,
} from "../clerk/useT3ConnectAuthPrompt";
import {
  describeConnectDeviceClient,
  endpointDefaultPreferenceKey,
  isServerNetworkAccessible,
  selectQrEndpointOption,
} from "../settings/ConnectionsSettings.logic";
import { settingsScopeEnvironmentLabel } from "../settings/settingsScopeAxis";
import { useAccessEnvironment } from "../settings/useAccessEnvironment";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { QRCodeSvg } from "../ui/qr-code";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { TunnelLimitAlert } from "./TunnelUsage";
import {
  findNewConnectedMobileSession,
  resolveConnectPhoneTarget,
  resolveDirectPhonePairingUrl,
  resolvePhoneTargetDisplayName,
  selectPhoneQrEndpoints,
} from "./connectPhone.logic";

const STORE_LINKS = [
  {
    store: "App Store",
    url: "https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824",
    Icon: AppleIcon,
  },
  {
    store: "Google Play",
    url: "https://play.google.com/store/apps/details?id=com.t3tools.t3code",
    Icon: AndroidIcon,
  },
] as const;

const EMPTY_ENDPOINTS: ReadonlyArray<AdvertisedEndpoint> = [];

/** Hosted once at the root so Cmd+K, Settings, Welcome, and About all share one dialog. */
export function ConnectPhoneDialogHost() {
  const request = useAtomValue(connectPhoneDialogAtom);
  return (
    <>
      {hasCloudPublicConfig() ? <ConnectPhoneAuthResumeWatcher /> : null}
      {request?.kind === "open" ? (
        <ConnectPhoneDialog
          requestedEnvironmentId={request.requestedEnvironmentId}
          explicitSelection={request.explicitSelection}
        />
      ) : null}
    </>
  );
}

/** Resumes the paused Connect your phone dialog on the same machine once Clerk sign-in completes. */
function ConnectPhoneAuthResumeWatcher() {
  const request = useAtomValue(connectPhoneDialogAtom);
  const { isLoaded, isSignedIn, userId } = useAuth({ treatPendingAsSignedOut: false });
  const clerk = useClerk();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resumes the phone setup dialog when Clerk finishes a sign-in started from it
  useEffect(() => {
    if (request?.kind !== "awaiting-sign-in") return;
    if (!isLoaded || !isSignedIn || !userId) return;
    if (request.previousAccountId !== null && userId === request.previousAccountId) return;
    resumeConnectPhoneAfterSignIn(request);
  }, [isLoaded, isSignedIn, request, userId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- watches Clerk's modal when a pending phone sign-in is restored after a browser OAuth redirect (e.g. MFA step)
  useEffect(() => {
    if (request?.kind !== "awaiting-sign-in") {
      stopPhoneSignInDismissalWatch();
      return;
    }
    return ensurePhoneSignInDismissalWatch(() => clerk.user?.id ?? null);
  }, [clerk, request?.kind]);

  return null;
}

type DialogSubView = "connect" | "advanced";

function ConnectPhoneDialog({
  requestedEnvironmentId,
  explicitSelection,
}: {
  readonly requestedEnvironmentId: EnvironmentId | null;
  readonly explicitSelection: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [pickedEnvironmentId, setPickedEnvironmentId] = useState<EnvironmentId | null>(
    requestedEnvironmentId,
  );
  const [explicitPick, setExplicitPick] = useState(explicitSelection);
  const [choosingComputer, setChoosingComputer] = useState(false);
  const [subView, setSubView] = useState<DialogSubView>("connect");
  const [showDownload, setShowDownload] = useState(false);

  const { candidates } = useAccessEnvironment(pickedEnvironmentId);
  const resolution = resolveConnectPhoneTarget({
    candidates,
    requestedId: pickedEnvironmentId,
    explicitSelection: explicitPick,
  });

  const openAccessSettings = (environmentId: EnvironmentId | null) => {
    closeConnectPhone();
    void navigate({
      to: "/settings/access",
      search: environmentId ? { machine: environmentId } : {},
    });
  };

  const selectCandidate = (environmentId: EnvironmentId) => {
    setPickedEnvironmentId(environmentId);
    setExplicitPick(true);
    setChoosingComputer(false);
    setShowDownload(false);
    setSubView("connect");
  };

  const showChooser =
    resolution.kind === "choose" || (choosingComputer && resolution.kind === "selected");

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : closeConnectPhone())}>
      <DialogPopup className="max-w-md">
        {resolution.kind === "none" ? (
          <NoHostView
            onOpenEnvironments={() => {
              closeConnectPhone();
              void navigate({ to: "/settings/connections" });
            }}
          />
        ) : showChooser ? (
          <ChooseComputerView
            candidates={candidates}
            reason={resolution.kind === "choose" ? resolution.reason : "unclear"}
            onSelect={selectCandidate}
          />
        ) : (
          <>
            {showDownload ? <DownloadAppView onBack={() => setShowDownload(false)} /> : null}
            {subView === "advanced" ? (
              <DirectPairingView
                key={resolution.environment.environmentId}
                environment={resolution.environment}
                candidates={candidates}
                hidden={showDownload}
                onChooseDifferent={candidates.length > 1 ? () => setChoosingComputer(true) : null}
                onBackToConnect={hasCloudPublicConfig() ? () => setSubView("connect") : null}
                onGetApp={() => setShowDownload(true)}
                onOpenAccessSettings={() =>
                  openAccessSettings(resolution.environment.environmentId)
                }
              />
            ) : hasCloudPublicConfig() ? (
              <ConfiguredConnectStep
                key={resolution.environment.environmentId}
                environment={resolution.environment}
                candidates={candidates}
                hidden={showDownload}
                onChooseDifferent={candidates.length > 1 ? () => setChoosingComputer(true) : null}
                onGetApp={() => setShowDownload(true)}
                onAdvanced={() => setSubView("advanced")}
                onOpenAccessSettings={() =>
                  openAccessSettings(resolution.environment.environmentId)
                }
                onPauseForSignIn={(previousAccountId) =>
                  pauseConnectPhoneForSignIn({
                    requestedEnvironmentId: resolution.environment.environmentId,
                    explicitSelection: true,
                    previousAccountId,
                  })
                }
              />
            ) : (
              <DirectPairingView
                key={resolution.environment.environmentId}
                environment={resolution.environment}
                candidates={candidates}
                hidden={showDownload}
                unavailableReason={gt`T3 Connect is not available in this build.`}
                onChooseDifferent={candidates.length > 1 ? () => setChoosingComputer(true) : null}
                onBackToConnect={null}
                onGetApp={() => setShowDownload(true)}
                onOpenAccessSettings={() =>
                  openAccessSettings(resolution.environment.environmentId)
                }
              />
            )}
          </>
        )}
      </DialogPopup>
    </Dialog>
  );
}

function NoHostView({ onOpenEnvironments }: { readonly onOpenEnvironments: () => void }) {
  const hosted = isHostedStaticApp();
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Connect your phone</T>
        </DialogTitle>
        <DialogDescription>
          {hosted ? (
            <T>Start T3 Code on a computer first, then connect your phone to the same account.</T>
          ) : (
            <T>Connect an environment first to pair your phone with it.</T>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {hosted ? (
          <div className="space-y-3">
            <p className="text-sm text-foreground">
              <T>Run on your computer:</T>
            </p>
            <InstallT3Commands command="t3 connect" />
          </div>
        ) : null}
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={closeConnectPhone}>
          <T>Close</T>
        </Button>
        <Button onClick={onOpenEnvironments}>
          <T>Open Environments</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function ChooseComputerView({
  candidates,
  reason,
  onSelect,
}: {
  readonly candidates: ReadonlyArray<EnvironmentPresentation>;
  readonly reason: "unclear" | "missing";
  readonly onSelect: (environmentId: EnvironmentId) => void;
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Connect your phone</T>
        </DialogTitle>
        <DialogDescription>
          {reason === "missing" ? (
            <T>The selected computer is no longer available. Choose a computer to continue.</T>
          ) : (
            <T>Choose which computer you want to reach from your phone.</T>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-2">
          {candidates.map((candidate) => (
            <button
              key={candidate.environmentId}
              type="button"
              onClick={() => onSelect(candidate.environmentId)}
              className="flex w-full items-center gap-3 rounded-lg border border-border bg-background px-3 py-2.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <EnvironmentMachineIcon
                aria-hidden
                kind={resolveEnvironmentMachineKind(candidate.serverConfig)}
                className="size-4 shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                {settingsScopeEnvironmentLabel(candidate, candidates)}
              </span>
              {candidate.connection.phase !== "connected" ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  <T>Offline</T>
                </span>
              ) : (
                <ArrowRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
              )}
            </button>
          ))}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={closeConnectPhone}>
          <T>Cancel</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function DownloadAppView({ onBack }: { readonly onBack: () => void }) {
  const gt = useGT();
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Get the T3 Code app</T>
        </DialogTitle>
        <DialogDescription>
          <T>Scan with your phone&apos;s Camera app to open the download page.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col items-center gap-4 rounded-xl border border-border bg-muted/20 p-4 sm:flex-row sm:items-center">
          <div className="shrink-0 rounded-lg bg-white p-2">
            <QRCodeSvg
              value={MOBILE_APP_URL}
              size={124}
              level="M"
              marginSize={1}
              title={gt`Download T3 Code from t3.codes/mobile`}
            />
          </div>
          <div className="min-w-0 space-y-2 text-center sm:text-left">
            <p className="text-sm font-medium text-foreground">
              <T>Download only</T>
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              <T>Already installed? Open T3 Code on your phone and sign in to T3 Connect.</T>
            </p>
            <div className="flex flex-wrap justify-center gap-2 pt-1 sm:justify-start">
              {STORE_LINKS.map(({ store, url, Icon }) => (
                <Button
                  key={store}
                  size="xs"
                  variant="outline"
                  render={<a href={url} target="_blank" rel="noreferrer noopener" />}
                >
                  <Icon />
                  {store}
                </Button>
              ))}
            </div>
          </div>
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <div className="flex w-full items-center justify-start">
          <Button size="sm" variant="ghost" onClick={onBack}>
            <ArrowLeftIcon />
            <T>Back to setup</T>
          </Button>
        </div>
      </DialogFooter>
    </>
  );
}

function AccountIdentityRow({
  accountLabel,
  authMethod,
}: {
  readonly accountLabel: string;
  readonly authMethod: string | null;
}) {
  const gt = useGT();
  const initial = accountLabel.trim().charAt(0).toUpperCase() || "T";
  return (
    <div className="flex items-center gap-3 rounded-lg border border-border/80 bg-muted/25 px-3 py-2.5">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold text-foreground">
        {initial}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-foreground">{accountLabel}</p>
        <p className="truncate text-xs text-muted-foreground">
          {authMethod ? gt`Last used here · ${{ method: authMethod }}` : gt`T3 Connect account`}
        </p>
      </div>
    </div>
  );
}

function SelectedComputerBar({
  environment,
  candidates,
  onChooseDifferent,
}: {
  readonly environment: EnvironmentPresentation;
  readonly candidates: ReadonlyArray<EnvironmentPresentation>;
  readonly onChooseDifferent: (() => void) | null;
}) {
  if (!onChooseDifferent) return null;
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs">
      <span className="flex min-w-0 items-center gap-2 font-medium text-foreground">
        <EnvironmentMachineIcon
          aria-hidden
          kind={resolveEnvironmentMachineKind(environment.serverConfig)}
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <span className="truncate">{settingsScopeEnvironmentLabel(environment, candidates)}</span>
      </span>
      <Button size="xs" variant="ghost" onClick={onChooseDifferent}>
        <T>Switch</T>
      </Button>
    </div>
  );
}

function ConfiguredConnectStep({
  environment,
  candidates,
  hidden = false,
  onChooseDifferent,
  onGetApp,
  onAdvanced,
  onOpenAccessSettings,
  onPauseForSignIn,
}: {
  readonly environment: EnvironmentPresentation;
  readonly candidates: ReadonlyArray<EnvironmentPresentation>;
  readonly hidden?: boolean;
  readonly onChooseDifferent: (() => void) | null;
  readonly onGetApp: () => void;
  readonly onAdvanced: () => void;
  readonly onOpenAccessSettings: () => void;
  readonly onPauseForSignIn: (previousAccountId: string | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = environment.environmentId;
  const machineLabel = settingsScopeEnvironmentLabel(environment, candidates);
  const { isLoaded, isSignedIn, userId } = useAuth({ treatPendingAsSignedOut: false });
  const { user } = useUser();
  const clerk = useClerk();
  const loadFailed = useClerkLoadFailed();
  const { openAuthPromptForPhoneSetup } = useT3ConnectAuthPrompt();
  const accountPage = useT3ConnectAccountPage();
  const usage = useManagedTunnelUsage();
  const controller = useCloudLinkController(environmentId);
  const turnOn = useT3ConnectTurnOn(environmentId);
  const discovery = useRelayEnvironmentDiscovery();
  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  const runReachabilityProbe = useAtomCommand(checkReachability, { reportFailure: false });
  const canReadAccess = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const canWriteAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canReadRelay = useEnvironmentScope(environmentId, AuthRelayReadScope);
  const approveDevice = useAtomCommand(authEnvironment.approveConnectDevice, {
    reportFailure: false,
  });
  const denyDevice = useAtomCommand(authEnvironment.revokePairingLink, { reportFailure: false });
  const nowMs = useNowSecond();

  const [isSharing, setIsSharing] = useState(false);
  const [isCheckingReachability, setIsCheckingReachability] = useState(false);
  const probedOnceRef = useRef(false);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(null);
  const [baselineSessionIds, setBaselineSessionIds] = useState<ReadonlySet<string> | null>(null);
  const [trackedUserId, setTrackedUserId] = useState<string | null | undefined>(userId);

  if (trackedUserId !== userId) {
    setTrackedUserId(userId);
    setBaselineSessionIds(null);
    setSelectedApprovalId(null);
  }

  const ownership = controller.ownership;

  const phoneTargetName = resolvePhoneTargetDisplayName({
    environmentId,
    localLabel: environment.label,
    serverLabel: environment.serverConfig?.environment.label,
    discoveredEnvironments: [...discovery.environments.values()].map((entry) => entry.environment),
  });

  const accessChanges = useEnvironmentQuery(
    isSignedIn && ownership.kind === "ready" && canReadAccess
      ? authEnvironment.accessChanges({ environmentId, input: null })
      : null,
    m,
  );
  const liveSessions =
    accessChanges.data?.type === "snapshot" ? accessChanges.data.payload.clientSessions : null;
  const pendingApprovalRequests =
    accessChanges.data?.type === "snapshot"
      ? accessChanges.data.payload.pairingLinks.flatMap((link) =>
          link.connectDeviceRequest && link.expiresAt.epochMilliseconds > nowMs
            ? [{ id: link.id, expiresAt: link.expiresAt, request: link.connectDeviceRequest }]
            : [],
        )
      : [];

  if (baselineSessionIds === null && liveSessions !== null) {
    setBaselineSessionIds(
      new Set(
        liveSessions.filter(isConnectedMobileClientSession).map((session) => session.sessionId),
      ),
    );
  }

  const newMobileSession =
    liveSessions === null
      ? null
      : findNewConnectedMobileSession({
          baselineSessionIds,
          sessions: liveSessions,
        });

  const triggerReachabilityCheck = useEffectEvent(async () => {
    setIsCheckingReachability(true);
    await runReachabilityProbe({ target: { environmentId } });
    controller.linkState.refresh();
    setIsCheckingReachability(false);
  });

  const ensureDiscoveryListed = useEffectEvent(() => {
    if (!discovery.listed && !discovery.refreshing) {
      void refreshDiscovery();
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the T3 Connect computer list so desktop can name the exact target button the phone will show
  useEffect(() => {
    if (isSignedIn) ensureDiscoveryListed();
  }, [isSignedIn]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- actively probes reachability when T3 Connect is on without a recent reachability check
  useEffect(() => {
    if (isSignedIn && ownership.kind === "checking-reachability" && !probedOnceRef.current) {
      probedOnceRef.current = true;
      void triggerReachabilityCheck();
    }
  }, [isSignedIn, ownership.kind]);

  const pollLinkState = useEffectEvent(() => controller.linkState.refresh());
  const shouldPollReachability =
    isSignedIn === true &&
    (ownership.kind === "checking-reachability" || ownership.kind === "unreachable");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the host link state every 5s while waiting for reachability to settle
  useEffect(() => {
    if (!shouldPollReachability) return;
    const interval = window.setInterval(() => pollLinkState(), 5_000);
    return () => window.clearInterval(interval);
  }, [shouldPollReachability]);

  // Policy denies T3 Connect: lead directly with allowed direct pairing options.
  if (turnOn.kind === "policy") {
    return (
      <DirectPairingView
        environment={environment}
        candidates={candidates}
        hidden={hidden}
        unavailableReason={turnOn.reason}
        onChooseDifferent={onChooseDifferent}
        onBackToConnect={null}
        onGetApp={onGetApp}
        onOpenAccessSettings={onOpenAccessSettings}
      />
    );
  }

  if (hidden) {
    return accountPage.portals;
  }

  const handleSignIn = () => {
    if (loadFailed) {
      retryClerkLoad();
      return;
    }
    onPauseForSignIn(null);
    openAuthPromptForPhoneSetup();
  };

  const handleSwitchAccount = async () => {
    const confirmed = await requestConfirmDialog(
      gt`Sign out of T3 Connect on this device?
Signing out removes this account’s T3 Connect routes from this client.`,
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    const previousUserId = userId ?? null;
    await settlePromise(() => clerk.signOut());
    onPauseForSignIn(previousUserId);
    openAuthPromptForPhoneSetup();
  };

  const handleShareComputer = async () => {
    if (isSharing) return;
    setIsSharing(true);
    probedOnceRef.current = false;
    // Keep existing agent activity and approval preferences intact.
    await controller.reconcileCloudState({
      managedTunnel: true,
      publish: controller.publishAgentActivity,
    });
    setIsSharing(false);
  };

  const handleApprovalDecision = async (id: string, approve: boolean) => {
    if (busyApprovalId !== null) return;
    setBusyApprovalId(id);
    const result = approve
      ? await approveDevice({ environmentId, input: { pairingLinkId: id } })
      : await denyDevice({ environmentId, input: { id } });
    setBusyApprovalId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: approve ? gt`Could not approve the device` : gt`Could not deny the device`,
          description: thrownErrorMessage(error, resolveMessage) ?? gt`An error occurred.`,
        }),
      );
    }
  };

  const handleConnectAnotherPhone = () => {
    if (liveSessions !== null) {
      setBaselineSessionIds(
        new Set(
          liveSessions.filter(isConnectedMobileClientSession).map((session) => session.sessionId),
        ),
      );
    }
  };

  const openAccountPage = accountPage.open;
  const openAccountPageAfterClose = openAccountPage
    ? (page: "t3-connect" | "t3-chat") => {
        closeConnectPhone();
        openAccountPage(page);
      }
    : null;

  const accountLabel = formatClerkAccountLabel(user) ?? gt`Signed in`;
  const authMethod = readClerkAuthMethodLabel(clerk, m);

  const footer = (
    <DialogFooter variant="bare">
      <div className="flex w-full items-center justify-between gap-2">
        <Button size="sm" variant="ghost" onClick={onGetApp}>
          <DownloadIcon />
          <T>Get the app</T>
        </Button>
        <Button size="sm" variant="ghost" onClick={onAdvanced}>
          <T>Advanced</T>
          <ArrowRightIcon />
        </Button>
      </div>
    </DialogFooter>
  );

  // Signed-out state
  if (!isSignedIn) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>
            <T>Connect your phone</T>
          </DialogTitle>
          <DialogDescription>
            {gt`Use T3 Connect to reach ${{ environment: machineLabel }} from anywhere. Your agents keep running here.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <SelectedComputerBar
              environment={environment}
              candidates={candidates}
              onChooseDifferent={onChooseDifferent}
            />
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border/80 bg-muted/25 px-3 py-2.5 text-sm">
              <span className="flex min-w-0 items-center gap-2 font-medium text-foreground">
                <EnvironmentMachineIcon
                  aria-hidden
                  kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <span className="truncate">{machineLabel}</span>
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                <T>Recommended · T3 Connect</T>
              </span>
            </div>
            <Button className="w-full" disabled={!isLoaded && !loadFailed} onClick={handleSignIn}>
              {loadFailed ? gt`Retry sign-in` : gt`Sign in to T3 Connect`}
              <ArrowRightIcon />
            </Button>
          </div>
        </DialogPanel>
        {footer}
        {accountPage.portals}
      </>
    );
  }

  // Signed in but missing relay read permission on this connection
  if (!canReadRelay) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>
            <T>Connect your phone</T>
          </DialogTitle>
          <DialogDescription>
            {gt`This connection cannot check T3 Connect settings on ${{ environment: machineLabel }}.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <SelectedComputerBar
              environment={environment}
              candidates={candidates}
              onChooseDifferent={onChooseDifferent}
            />
            <p className="text-sm text-muted-foreground">
              <T>
                Enable T3 Connect directly on <Var>{machineLabel}</Var>, or use Advanced to pair
                over your network.
              </T>
            </p>
            <CommandBlock command="t3 connect link" />
          </div>
        </DialogPanel>
        {footer}
        {accountPage.portals}
      </>
    );
  }

  // Active approval request on a ready host
  const activeApproval =
    ownership.kind === "ready" && canWriteAccess
      ? (pendingApprovalRequests.find((entry) => entry.id === selectedApprovalId) ??
        pendingApprovalRequests[0])
      : undefined;
  if (activeApproval) {
    const busy = busyApprovalId === activeApproval.id;
    return (
      <>
        <DialogHeader>
          <DialogTitle>
            <T>Is this your phone?</T>
          </DialogTitle>
          <DialogDescription>
            <T>Compare this with the code on your phone. Approve only if both codes match.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {pendingApprovalRequests.length > 1 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {pendingApprovalRequests.map((entry) => (
                  <Button
                    key={entry.id}
                    size="xs"
                    variant={entry.id === activeApproval.id ? "default" : "outline"}
                    onClick={() => setSelectedApprovalId(entry.id)}
                  >
                    {entry.request.verificationCode}
                  </Button>
                ))}
              </div>
            ) : null}
            <div className="rounded-lg border border-border bg-muted/30 px-4 py-4 text-center">
              <p className="font-mono text-2xl font-semibold tracking-widest text-foreground tabular-nums">
                {activeApproval.request.verificationCode}
              </p>
              <p className="mt-1.5 text-xs text-muted-foreground">
                {describeConnectDeviceClient(activeApproval.request, m)}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {formatExpiresInLabel(DateTime.formatIso(activeApproval.expiresAt), nowMs, m)}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button
                className="flex-1"
                variant="outline"
                disabled={busy}
                onClick={() => void handleApprovalDecision(activeApproval.id, false)}
              >
                <T>Deny</T>
              </Button>
              <Button
                className="flex-1"
                disabled={busy}
                onClick={() => void handleApprovalDecision(activeApproval.id, true)}
              >
                {busy ? gt`Approving…` : gt`Approve`}
              </Button>
            </div>
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button size="sm" variant="ghost" onClick={onOpenAccessSettings}>
            <T>Manage devices in Sharing &amp; access</T>
          </Button>
        </DialogFooter>
        {accountPage.portals}
      </>
    );
  }

  // Newly connected mobile session observed since dialog opened
  if (ownership.kind === "ready" && newMobileSession !== null) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>
            <T>A phone connected</T>
          </DialogTitle>
          <DialogDescription>
            {gt`${{ device: describeConnectDeviceClient(newMobileSession, m) }} is connected to ${{ environment: phoneTargetName }}. Keep this computer awake and T3 Code running.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-3">
            <div className="flex items-center gap-2 rounded-lg border border-success/30 bg-success/10 px-3 py-2.5 text-sm font-medium text-success-foreground">
              <CheckIcon className="size-4 shrink-0" />
              <T>Mobile session active</T>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <Button size="xs" variant="ghost" onClick={handleConnectAnotherPhone}>
                <T>Connect another phone</T>
              </Button>
              <Button size="xs" variant="ghost" onClick={onOpenAccessSettings}>
                <T>Manage devices</T>
              </Button>
            </div>
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button onClick={closeConnectPhone}>
            <T>Done</T>
          </Button>
        </DialogFooter>
        {accountPage.portals}
      </>
    );
  }

  // Signed in: branch on shared account-ownership check
  const renderSignedInBody = () => {
    switch (ownership.kind) {
      case "loading":
        return (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner size="sm" tone="muted" />
            <T>Checking T3 Connect…</T>
          </p>
        );
      case "error":
        return (
          <div className="space-y-3">
            <p className="text-sm text-destructive">{ownership.message}</p>
            <Button variant="outline" size="sm" onClick={() => controller.linkState.refresh()}>
              <RefreshCwIcon />
              <T>Check again</T>
            </Button>
          </div>
        );
      case "other-account":
        return (
          <div className="space-y-3">
            <p className="text-sm font-medium text-foreground">
              {gt`${{ environment: machineLabel }} is linked to another T3 account.`}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              <T>
                Unlink it in Sharing &amp; access before switching accounts, or sign in with the
                original T3 account.
              </T>
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={onOpenAccessSettings}>
                <T>Review in Sharing &amp; access</T>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void handleSwitchAccount()}>
                <T>Sign in with another account</T>
              </Button>
            </div>
          </div>
        );
      case "unknown-owner":
        return (
          <div className="space-y-3">
            <p className="text-sm font-medium text-foreground">
              {gt`Could not verify which T3 account owns ${{ environment: machineLabel }}.`}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              <T>
                Check the link in Sharing &amp; access, or update T3 Code on{" "}
                <Var>{machineLabel}</Var>.
              </T>
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" onClick={onOpenAccessSettings}>
                <T>Review in Sharing &amp; access</T>
              </Button>
              <Button size="sm" variant="ghost" onClick={() => controller.linkState.refresh()}>
                <T>Check again</T>
              </Button>
            </div>
          </div>
        );
      case "unlinked":
      case "revoked":
      case "activity-only":
        if (turnOn.kind === "on-host") {
          return (
            <div className="space-y-3">
              <p className="text-sm text-foreground">
                <T>
                  Enable T3 Connect directly on <Var>{machineLabel}</Var>:
                </T>
              </p>
              <CommandBlock command="t3 connect link" />
              <p className="text-xs text-muted-foreground">
                <T>
                  Then restart T3 Code on <Var>{machineLabel}</Var>.
                </T>
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  controller.linkState.refresh();
                  void refreshDiscovery();
                }}
              >
                <RefreshCwIcon />
                <T>Check again</T>
              </Button>
            </div>
          );
        }
        return (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              {ownership.kind === "activity-only"
                ? gt`${{ environment: machineLabel }} only publishes agent activity right now. Share it so devices on this T3 Connect account can open threads.`
                : ownership.kind === "revoked"
                  ? gt`${{ environment: machineLabel }} was removed from T3 Connect. Share it again so devices on this T3 Connect account can reach it.`
                  : gt`Other devices signed in to this T3 Connect account will be able to access ${{ environment: machineLabel }}.`}
            </p>
            <Button
              className="w-full"
              disabled={isSharing}
              onClick={() => void handleShareComputer()}
            >
              {isSharing ? (
                <>
                  <Spinner size="sm" />
                  <T>Sharing…</T>
                </>
              ) : (
                <>
                  {gt`Share ${{ environment: machineLabel }}`}
                  <ArrowRightIcon />
                </>
              )}
            </Button>
            {controller.operationError ? (
              <p className="text-xs text-destructive">{controller.operationError}</p>
            ) : null}
            {controller.tunnelLimit !== null ? (
              <TunnelLimitAlert
                upgrade={usage.upgrade}
                onLinkT3Chat={
                  openAccountPageAfterClose ? () => openAccountPageAfterClose("t3-chat") : null
                }
                onManageTunnels={
                  openAccountPageAfterClose ? () => openAccountPageAfterClose("t3-connect") : null
                }
              />
            ) : null}
          </div>
        );
      case "checking-reachability":
        return (
          <div className="space-y-3">
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner size="sm" tone="muted" />
              {gt`Checking connection to ${{ environment: phoneTargetName }}…`}
            </p>
            <Button
              size="sm"
              variant="outline"
              disabled={isCheckingReachability}
              onClick={() => void triggerReachabilityCheck()}
            >
              <RefreshCwIcon />
              <T>Check again</T>
            </Button>
          </div>
        );
      case "unreachable":
        return (
          <div className="space-y-3">
            <p className="text-sm font-medium text-foreground">
              {gt`T3 Connect is on, but your phone cannot reach ${{ environment: machineLabel }}.`}
            </p>
            <p className="text-xs leading-relaxed text-destructive">
              {[
                ownership.reachability.reason,
                ownership.reachability.hint,
                gt`Fix: ${{ fix: ownership.reachability.fix }}`,
              ]
                .filter(Boolean)
                .join(" ")}{" "}
              <a
                href={connectReachabilityHelpUrl(ownership.reachability.cause)}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2"
              >
                <T>More info</T>
              </a>
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={isCheckingReachability}
                onClick={() => void triggerReachabilityCheck()}
              >
                <RefreshCwIcon />
                <T>Check again</T>
              </Button>
              <Button size="sm" variant="ghost" onClick={onOpenAccessSettings}>
                <T>Open Sharing &amp; access</T>
              </Button>
            </div>
          </div>
        );
      case "ready":
        return (
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-xs font-medium text-success-foreground">
              <span className="size-2 rounded-full bg-success" aria-hidden />
              {gt`${{ environment: phoneTargetName }} is ready`}
            </div>
            <div className="flex items-center gap-3 rounded-lg border border-border bg-muted/20 px-3 py-2.5 text-sm">
              <SmartphoneIcon className="size-4 shrink-0 text-muted-foreground" />
              <p className="min-w-0 flex-1 text-foreground">
                <T>
                  On your phone, tap{" "}
                  <strong className="font-semibold">
                    Open <Var>{phoneTargetName}</Var>
                  </strong>
                  .
                </T>
              </p>
            </div>
            <p className="text-xs text-muted-foreground">
              <T>On an older mobile app, tap Add environment → Sign in to T3 Connect.</T>
            </p>
            <div className="flex items-center justify-between pt-0.5">
              <Button size="xs" variant="ghost" onClick={onOpenAccessSettings}>
                <T>Manage devices in Sharing &amp; access</T>
              </Button>
            </div>
          </div>
        );
    }
  };

  const title =
    ownership.kind === "unlinked" ||
    ownership.kind === "revoked" ||
    ownership.kind === "activity-only"
      ? turnOn.kind === "here"
        ? gt`Share ${{ environment: machineLabel }}?`
        : gt`Connect your phone`
      : gt`Connect your phone`;

  const description =
    ownership.kind === "ready"
      ? gt`Sign in to T3 Code on your phone with this account.`
      : undefined;

  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {description ? <DialogDescription>{description}</DialogDescription> : null}
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4">
          <SelectedComputerBar
            environment={environment}
            candidates={candidates}
            onChooseDifferent={onChooseDifferent}
          />
          <AccountIdentityRow accountLabel={accountLabel} authMethod={authMethod} />
          {renderSignedInBody()}
        </div>
      </DialogPanel>
      {footer}
      {accountPage.portals}
    </>
  );
}

function DirectPairingView({
  environment,
  candidates,
  hidden = false,
  unavailableReason,
  onChooseDifferent,
  onBackToConnect,
  onGetApp,
  onOpenAccessSettings,
}: {
  readonly environment: EnvironmentPresentation;
  readonly candidates: ReadonlyArray<EnvironmentPresentation>;
  readonly hidden?: boolean;
  readonly unavailableReason?: string;
  readonly onChooseDifferent: (() => void) | null;
  readonly onBackToConnect: (() => void) | null;
  readonly onGetApp: () => void;
  readonly onOpenAccessSettings: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = environment.environmentId;
  const machineLabel = settingsScopeEnvironmentLabel(environment, candidates);
  const desktopBridge = window.desktopBridge;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isPrimaryAccess = environmentId === primaryEnvironmentId;
  const canMaintain = useEnvironmentScope(environmentId, AuthEnvironmentMaintainScope);
  const canWriteAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canManageLocalBackend = isPrimaryAccess && !isLocalEnvironmentDisabled() && canMaintain;
  const sessionState = useEnvironmentSessionState(environmentId);
  const delegatableScopes = sessionState.data?.authenticated
    ? (sessionState.data.permissions ?? sessionState.data.scopes ?? [])
    : [];
  const policy = useManagedPolicy(environmentId);
  const remoteClientsDenial = managedCapabilityDenial(policy, "remoteClients", m);
  const defaultAdvertisedEndpointKey = useUiStateStore(
    (state) => state.defaultAdvertisedEndpointKey,
  );
  const desktopNetworkAccess = useEnvironmentQuery(
    canManageLocalBackend && desktopBridge ? desktopNetworkAccessStateAtom : null,
    m,
  );
  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });
  const revokePairingLink = useAtomCommand(authEnvironment.revokePairingLink, {
    reportFailure: false,
  });
  const nowMs = useNowSecond();
  const { copyToClipboard } = useCopyToClipboard();

  const [confirmingNetworkEnable, setConfirmingNetworkEnable] = useState(false);
  const [isUpdatingExposure, setIsUpdatingExposure] = useState(false);
  const [exposureError, setExposureError] = useState<string | null>(null);
  const [selectedEndpointId, setSelectedEndpointId] = useState<string | null>(null);
  const [createdLink, setCreatedLink] = useState<AuthPairingCredentialResult | null>(null);
  const [isCreatingLink, setIsCreatingLink] = useState(false);
  const [isRevokingLink, setIsRevokingLink] = useState(false);
  const [revokedLink, setRevokedLink] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);

  const useDesktopExposure = desktopBridge !== undefined && canManageLocalBackend;
  const exposureState = desktopNetworkAccess.data?.serverExposureState ?? null;
  const advertisedEndpoints = desktopNetworkAccess.data?.advertisedEndpoints ?? EMPTY_ENDPOINTS;
  const qrEndpoints = selectPhoneQrEndpoints(advertisedEndpoints);
  const currentAuthPolicy = useDesktopExposure ? null : (sessionState.data?.auth.policy ?? null);
  const isNetworkAccessible = useDesktopExposure
    ? exposureState?.mode === "network-accessible" || qrEndpoints.length > 0
    : isServerNetworkAccessible({
        authPolicy: currentAuthPolicy,
        directEndpoints: environment.serverConfig?.directEndpoints,
      });

  const qrEndpointOptions = qrEndpoints.map((endpoint) => ({
    id: endpoint.id,
    preferenceKey: endpointDefaultPreferenceKey(endpoint),
    qrShareable: true,
    endpoint,
  }));
  const selectedQrOption = selectQrEndpointOption(
    qrEndpointOptions,
    selectedEndpointId,
    defaultAdvertisedEndpointKey,
  );

  const standardScopes = AuthStandardClientScopes.filter((scope) =>
    delegatableScopes.includes(scope),
  );

  const handleEnableNetworkAccess = async () => {
    if (!desktopBridge || !canManageLocalBackend || isUpdatingExposure) return;
    setIsUpdatingExposure(true);
    setExposureError(null);
    const settled = await settlePromise(async () => {
      await desktopBridge.setServerExposureMode("network-accessible");
      refreshDesktopNetworkAccessState();
      setConfirmingNetworkEnable(false);
    });
    if (settled._tag === "Failure") {
      const error = Cause.squash(settled.cause);
      setExposureError(
        error instanceof Error
          ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
          : gt`Failed to enable network access.`,
      );
    }
    setIsUpdatingExposure(false);
  };

  const handleCreatePairingQr = async () => {
    if (
      isCreatingLink ||
      !readEnvironmentScope(environmentId, AuthAccessWriteScope) ||
      standardScopes.length === 0
    ) {
      return;
    }
    setIsCreatingLink(true);
    setPairingError(null);
    setRevokedLink(false);
    const result = await createPairingCredential({
      environmentId,
      input: {
        label: gt`Phone`,
        scopes: standardScopes,
      },
    });
    setIsCreatingLink(false);
    if (result._tag === "Success") {
      setCreatedLink(result.value);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setPairingError(
        error instanceof Error
          ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
          : gt`Could not create pairing link.`,
      );
    }
  };

  const handleRevokeLink = async () => {
    if (!createdLink || isRevokingLink) return;
    setIsRevokingLink(true);
    setPairingError(null);
    const result = await revokePairingLink({
      environmentId,
      input: { id: createdLink.id },
    });
    setIsRevokingLink(false);
    if (result._tag === "Success") {
      setRevokedLink(true);
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setPairingError(
        error instanceof Error
          ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
          : gt`Could not revoke pairing link.`,
      );
    }
  };

  const linkExpired = createdLink !== null && createdLink.expiresAt.epochMilliseconds <= nowMs;
  const linkClosed = createdLink !== null && (revokedLink || linkExpired);

  const directEndpoints = environment.serverConfig?.directEndpoints;
  const canRenderPairingQr =
    resolveDirectPhonePairingUrl({
      selectedAdvertisedEndpoint: selectedQrOption?.endpoint ?? null,
      directEndpoints,
      isPrimaryAccess,
      credential: "preview",
    }) !== null;

  const qrPairingUrl =
    createdLink !== null && !linkClosed
      ? resolveDirectPhonePairingUrl({
          selectedAdvertisedEndpoint: selectedQrOption?.endpoint ?? null,
          directEndpoints,
          isPrimaryAccess,
          credential: createdLink.credential,
        })
      : null;

  const renderBody = () => {
    if (remoteClientsDenial !== undefined) {
      return <p className="text-sm text-muted-foreground">{remoteClientsDenial}</p>;
    }

    if (confirmingNetworkEnable && desktopBridge && canManageLocalBackend) {
      return (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            <T>
              Other devices on this network can reach T3 Code. Only paired devices get access. T3
              Code will restart.
            </T>
          </p>
          {exposureError ? <p className="text-xs text-destructive">{exposureError}</p> : null}
          <div className="flex items-center gap-2">
            <Button
              className="flex-1"
              variant="outline"
              disabled={isUpdatingExposure}
              onClick={() => setConfirmingNetworkEnable(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              className="flex-1"
              disabled={isUpdatingExposure}
              onClick={() => void handleEnableNetworkAccess()}
            >
              {isUpdatingExposure ? (
                <>
                  <Spinner size="sm" />
                  <T>Restarting…</T>
                </>
              ) : (
                gt`Enable and restart`
              )}
            </Button>
          </div>
        </div>
      );
    }

    if (!isNetworkAccessible) {
      return (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            {desktopBridge && canManageLocalBackend
              ? gt`Your phone needs a way to reach ${{ environment: machineLabel }}. Use the same local network or Tailscale.`
              : gt`Only this machine can connect right now. Start T3 Code with a non-loopback host (such as t3 serve --lan or t3 pair), or enable Tailscale.`}
          </p>
          {desktopBridge && canManageLocalBackend ? (
            <>
              <div className="flex items-center justify-between rounded-lg border border-border/80 bg-muted/25 px-3 py-2 text-xs">
                <span className="font-medium text-foreground">
                  <T>Network access</T>
                </span>
                <span className="text-muted-foreground">
                  <T>Off</T>
                </span>
              </div>
              {exposureError ? <p className="text-xs text-destructive">{exposureError}</p> : null}
              <Button className="w-full" onClick={() => setConfirmingNetworkEnable(true)}>
                <T>Review network access</T>
              </Button>
            </>
          ) : (
            <CommandBlock command="t3 pair" />
          )}
        </div>
      );
    }

    if (!canWriteAccess || standardScopes.length === 0) {
      return (
        <p className="text-sm text-muted-foreground">
          {gt`This connection cannot create pairing links for ${{ environment: machineLabel }}.`}
        </p>
      );
    }

    if (linkClosed) {
      return (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">
            <T>This pairing link is closed. Create a new one-time link to try again.</T>
          </p>
          <Button
            className="w-full"
            disabled={isCreatingLink}
            onClick={() => void handleCreatePairingQr()}
          >
            {isCreatingLink
              ? gt`Creating…`
              : canRenderPairingQr
                ? gt`Create new pairing QR`
                : gt`Create new pairing code`}
          </Button>
        </div>
      );
    }

    if (createdLink !== null) {
      return (
        <div className="space-y-4">
          {qrEndpointOptions.length > 1 && selectedQrOption ? (
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Address</T>
              </span>
              <Select
                value={selectedQrOption.id}
                onValueChange={(value) => {
                  if (typeof value === "string") setSelectedEndpointId(value);
                }}
              >
                <SelectTrigger size="sm" className="w-auto max-w-60" aria-label={gt`Address`}>
                  <SelectValue>{selectedQrOption.endpoint.label}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {qrEndpointOptions.map((option) => (
                    <SelectItem hideIndicator key={option.id} value={option.id}>
                      {option.endpoint.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}

          {qrPairingUrl ? (
            <div className="flex flex-col items-center gap-4 rounded-xl border border-border bg-muted/20 p-4 sm:flex-row sm:items-center">
              <div className="shrink-0 rounded-lg bg-white p-2">
                <QRCodeSvg
                  value={qrPairingUrl}
                  size={132}
                  level="M"
                  marginSize={1}
                  title={gt`One-time pairing QR code`}
                />
              </div>
              <div className="min-w-0 space-y-1.5 text-center sm:text-left">
                <p className="text-sm font-medium text-foreground">
                  <T>Scan in T3 Code</T>
                </p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  <T>In T3 Code on your phone, tap Advanced, then Scan pairing QR.</T>
                </p>
                <p className="text-xs text-muted-foreground">
                  {formatExpiresInLabel(DateTime.formatIso(createdLink.expiresAt), nowMs, m)}
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-2 rounded-xl border border-border bg-muted/20 p-3.5">
              <p className="text-sm font-medium text-foreground">
                <T>Enter address and code</T>
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                <T>
                  In T3 Code on your phone, tap Advanced and enter this computer&apos;s reachable
                  address along with this one-time code.
                </T>
              </p>
              <code className="block break-all rounded-md border border-border/70 bg-background px-2.5 py-2 font-mono text-xs text-foreground">
                {createdLink.credential}
              </code>
              <p className="text-xs text-muted-foreground">
                {formatExpiresInLabel(DateTime.formatIso(createdLink.expiresAt), nowMs, m)}
              </p>
            </div>
          )}

          {pairingError ? <p className="text-xs text-destructive">{pairingError}</p> : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => copyToClipboard(qrPairingUrl ?? createdLink.credential)}
            >
              <CopyIcon />
              {qrPairingUrl ? gt`Copy link` : gt`Copy code`}
            </Button>
            <Button
              size="sm"
              variant="destructive-outline"
              disabled={isRevokingLink}
              onClick={() => void handleRevokeLink()}
            >
              {isRevokingLink ? gt`Revoking…` : gt`Revoke link`}
            </Button>
          </div>
        </div>
      );
    }

    return (
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          {selectedQrOption
            ? gt`Use ${{ route: selectedQrOption.endpoint.label }} on your local network or Tailscale. In T3 Code on your phone, choose Advanced.`
            : gt`Create a one-time pairing code with Standard access. In T3 Code on your phone, choose Advanced.`}
        </p>
        {selectedQrOption ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/25 px-3 py-2 text-xs">
            <span className="truncate font-medium text-foreground">
              {selectedQrOption.endpoint.label}
            </span>
            <span className="shrink-0 text-muted-foreground">
              <T>Standard access</T>
            </span>
          </div>
        ) : null}
        {pairingError ? <p className="text-xs text-destructive">{pairingError}</p> : null}
        <Button
          className="w-full"
          disabled={isCreatingLink}
          onClick={() => void handleCreatePairingQr()}
        >
          {isCreatingLink
            ? gt`Creating…`
            : canRenderPairingQr
              ? gt`Create pairing QR`
              : gt`Create pairing code`}
        </Button>
        <div className="flex items-center justify-between pt-0.5">
          <Button size="xs" variant="ghost" onClick={onOpenAccessSettings}>
            <T>Custom permissions in Sharing &amp; access</T>
          </Button>
        </div>
      </div>
    );
  };

  if (hidden) {
    return null;
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {confirmingNetworkEnable
            ? gt`Enable network access?`
            : createdLink !== null && !linkClosed
              ? gt`Pair with ${{ environment: machineLabel }}`
              : gt`Pair over your network`}
        </DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <div className="space-y-4">
          <SelectedComputerBar
            environment={environment}
            candidates={candidates}
            onChooseDifferent={onChooseDifferent}
          />
          {unavailableReason ? (
            <p className="rounded-lg border border-border/80 bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
              {unavailableReason}
            </p>
          ) : null}
          {renderBody()}
        </div>
      </DialogPanel>
      <DialogFooter variant="bare">
        <div className="flex w-full items-center justify-between gap-2">
          {onBackToConnect ? (
            <Button size="sm" variant="ghost" onClick={onBackToConnect}>
              <ArrowLeftIcon />
              <T>Back to T3 Connect</T>
            </Button>
          ) : (
            <Button size="sm" variant="ghost" onClick={onGetApp}>
              <DownloadIcon />
              <T>Get the app</T>
            </Button>
          )}
          {onBackToConnect ? (
            <Button size="sm" variant="ghost" onClick={onGetApp}>
              <DownloadIcon />
              <T>Get the app</T>
            </Button>
          ) : null}
        </div>
      </DialogFooter>
    </>
  );
}
