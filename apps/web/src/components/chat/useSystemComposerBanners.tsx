import { ManageSandboxButton } from "../sandbox/SandboxConnectionActions";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";
import { T, msg, useGT, useMessages } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useStableCallback } from "../../hooks/useStableCallback";
import { useClientSettings } from "../../hooks/useSettings";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { BoxIcon, LoaderCircleIcon, MoonIcon, WifiOffIcon } from "lucide-react";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { environmentCatalog } from "../../connection/catalog";
import { retryClerkLoad } from "../clerk/clerkLoadFailure";
import { ConnectionDiagnosisHeadline } from "../settings/ConnectionDiagnosisDetails";
import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import {
  useEnvironmentDisconnectDelay,
  useEnvironmentStateHeldFor,
} from "../../hooks/useEnvironmentDisconnectDelay";
import { type SandboxSleepThreadStatus } from "@t3tools/contracts/sandbox";
import type { SandboxSleepState } from "../../state/sandbox.logic";
import { serverEnvironment } from "../../state/server";
import { type EnvironmentPresentation } from "../../state/environments";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { ENVIRONMENT_RECONNECT_WARNING_GRACE_MS } from "../ChatView.logic";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { refusedUpdateReason, serverUpdateFailureText } from "@t3tools/client-runtime/state/server";
import {
  ServerUpdateAction,
  ServerUpdateErrorText,
  serverUpdateStageLabel,
} from "../ServerUpdateAction";
import { useAutoBalanceUpdateBanner } from "./useAutoBalanceUpdateBanner";
import { ComposerServerUpdateIcon } from "./ComposerServerUpdateStatus";
import {
  dismissServerUpdateFailure,
  isServerUpdateFailureDismissed,
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  supportsDesktopAppUpdate,
} from "../../versionSkew";

export type EnvironmentUnavailableState = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: EnvironmentConnectionPresentation;
};

interface SystemComposerBannersInput {
  readonly activeEnvironment: EnvironmentPresentation | null;
  readonly activeEnvironmentUnavailable: boolean;
  readonly activeEnvironmentUnavailableState: EnvironmentUnavailableState | null;
  readonly activeThreadEnvironmentId: EnvironmentId | null;
  readonly serverConfig: EnvironmentPresentation["serverConfig"] | null;
  readonly hasMultipleRegisteredEnvironments: boolean;
  readonly automaticEnvironment: boolean;
  readonly autoUpdateEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly activeSandboxSleepState?: SandboxSleepState | null | undefined;
  readonly activeSandboxSleepThreadStatus?: SandboxSleepThreadStatus | null | undefined;
  readonly activeSandboxName?: string | null | undefined;
  readonly onWakeActiveSandbox?: (() => void) | undefined;
  readonly sandboxDispatchBusy?: boolean | undefined;
}

/**
 * The composer banners about the machine itself: offline or reconnecting,
 * a server update, and auto-balanced machines that need one.
 */
export function useSystemComposerBanners(input: SystemComposerBannersInput) {
  const {
    activeEnvironment,
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableState,
    activeThreadEnvironmentId,
    serverConfig,
    hasMultipleRegisteredEnvironments,
    automaticEnvironment,
    autoUpdateEnvironments,
    activeSandboxSleepState = null,
    activeSandboxSleepThreadStatus = null,
    activeSandboxName = null,
    onWakeActiveSandbox,
    sandboxDispatchBusy = false,
  } = input;
  const gt = useGT();
  const messages = useMessages();
  const sandboxNameScript = useClientSettings((settings) => settings.sandboxNameScript);
  const activeSandboxDisplayName = activeSandboxName
    ? displaySandboxName(activeSandboxName, sandboxNameScript)
    : null;
  const navigate = useNavigate();
  const router = useRouter();
  const onRoute = useOwnerWindow() === window;
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const setEnvironmentEnabled = useAtomCommand(environmentCatalog.setEnabled, {
    reportFailure: false,
  });
  const activeEnvironmentConnectionPhase = activeEnvironment?.connection.phase ?? "available";
  const activeReconnectingEnvironmentId =
    activeEnvironmentConnectionPhase === "connecting" ||
    activeEnvironmentConnectionPhase === "reconnecting"
      ? (activeEnvironment?.environmentId ?? null)
      : null;
  // Each reconnect attempt gets its own grace period, including a later one to
  // the same environment.
  const reconnectWarningGraceElapsed = useEnvironmentStateHeldFor(
    activeReconnectingEnvironmentId,
    ENVIRONMENT_RECONNECT_WARNING_GRACE_MS,
  );
  const handleReconnectActiveEnvironment = async (environmentId: EnvironmentId) => {
    // A retry does nothing while the environment is switched off.
    const result =
      activeEnvironment?.entry.enabled === false
        ? await setEnvironmentEnabled({ environmentId, enabled: true })
        : await retryEnvironment(environmentId);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: messages(msg("Could not reconnect environment")),
          description: thrownErrorMessage(error, messages) ?? messages(msg("Failed to reconnect.")),
        }),
      );
    }
  };
  const handleReconnectActiveEnvironmentStable = useStableCallback(
    handleReconnectActiveEnvironment,
  );
  const disconnectDelayElapsed = useEnvironmentDisconnectDelay(
    activeEnvironmentUnavailable && activeEnvironment ? activeEnvironment.environmentId : null,
  );
  const canDisconnectActiveEnvironment =
    disconnectDelayElapsed &&
    activeEnvironment !== null &&
    activeEnvironment.entry.target._tag !== "PrimaryConnectionTarget" &&
    !isDesktopLocalConnectionTarget(activeEnvironment.entry.target);
  const [disconnectingEnvironment, setDisconnectingEnvironment] = useState(false);
  const handleDisconnectActiveEnvironment = async (environmentId: EnvironmentId) => {
    setDisconnectingEnvironment(true);
    const pathname = router.latestLocation.pathname;
    const result = await setEnvironmentEnabled({ environmentId, enabled: false });
    setDisconnectingEnvironment(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: messages(msg("Could not disconnect server")),
            description:
              thrownErrorMessage(error, messages) ?? messages(msg("Failed to disconnect.")),
          }),
        );
      }
      return;
    }
    // The disconnect can outlast the user's stay on this thread; leave wherever they went since.
    // A thread pop-out is off the route, which shows another thread in the main window.
    if (!onRoute || router.latestLocation.pathname !== pathname) return;
    void navigate({ to: "/", replace: true });
  };
  const handleDisconnectActiveEnvironmentStable = useStableCallback(
    handleDisconnectActiveEnvironment,
  );
  const autoBalanceUpdateBanner = useAutoBalanceUpdateBanner(autoUpdateEnvironments);
  const versionMismatch = resolveServerConfigVersionMismatch(serverConfig, messages);
  const versionMismatchServerName =
    hasMultipleRegisteredEnvironments && activeThreadEnvironmentId !== null
      ? (activeEnvironment?.displayLabel ??
        serverConfig?.environment.label ??
        activeThreadEnvironmentId)
      : null;
  const versionMismatchServerLabel =
    versionMismatchServerName !== null
      ? gt`${{ environment: versionMismatchServerName }} server`
      : gt({ context: "noun, the T3 Code server" })`server`;
  const serverUpdateEnvironmentId = activeThreadEnvironmentId;
  const versionMismatchSelfUpdate = resolveServerSelfUpdateCapability(serverConfig);
  const versionMismatchInstallation = serverConfig?.environment.capabilities.serverInstallation;
  const versionMismatchDesktopAppUpdate = supportsDesktopAppUpdate(serverConfig);
  const serverUpdateState = useAtomValue(
    serverEnvironment.updateStateAtom(serverUpdateEnvironmentId),
  );
  const [dismissedServerUpdateState, setDismissedServerUpdateState] = useState<
    typeof serverUpdateState | null
  >(null);
  const serverUpdateFailureDismissed =
    serverUpdateState === dismissedServerUpdateState ||
    isServerUpdateFailureDismissed(serverUpdateState);
  return (() => {
    const items: ComposerBannerStackItem[] = [];
    const updateRunning = serverUpdateState.status === "running";
    const unavailableConnection = activeEnvironmentUnavailableState?.connection ?? null;
    const disconnectAction =
      canDisconnectActiveEnvironment && activeEnvironmentUnavailableState ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={disconnectingEnvironment}
          title={gt`Hide this server's threads. Switch it on again in Environments.`}
          onClick={() =>
            void handleDisconnectActiveEnvironmentStable(
              activeEnvironmentUnavailableState.environmentId,
            )
          }
        >
          <T>Disconnect server</T>
        </Button>
      ) : undefined;
    const manageSandboxAction =
      activeSandboxName && activeSandboxSleepState !== "deleted" ? (
        <ManageSandboxButton name={activeSandboxName} />
      ) : null;
    const environmentReconnecting =
      unavailableConnection !== null &&
      (unavailableConnection.phase === "connecting" ||
        unavailableConnection.phase === "reconnecting");
    const awaitingApproval = unavailableConnection?.awaitingApproval === true;
    const signInMissing = unavailableConnection?.signInMissing === true;
    const suppressUnavailableBanner =
      environmentReconnecting &&
      !awaitingApproval &&
      (updateRunning || !reconnectWarningGraceElapsed);
    const showUnavailableBanner =
      !sandboxDispatchBusy &&
      activeEnvironmentUnavailableState !== null &&
      unavailableConnection !== null &&
      !suppressUnavailableBanner;
    if (
      !sandboxDispatchBusy &&
      activeEnvironmentUnavailableState !== null &&
      activeSandboxSleepState === "asleep"
    ) {
      items.push({
        id: `sandbox-asleep:${activeEnvironmentUnavailableState.environmentId}`,
        variant: "default",
        group: "environment",
        icon: <MoonIcon className="text-warning-foreground" />,
        title: activeSandboxDisplayName
          ? gt`Sandbox ${{ sandbox: activeSandboxDisplayName }} is asleep`
          : gt`Sandbox is asleep`,
        description:
          activeSandboxSleepThreadStatus === "paused"
            ? gt`Paused mid-turn when the sandbox slept. Wake it to resume or send a message.`
            : gt`Send a message to wake it automatically, or wake it now.`,
        actions:
          onWakeActiveSandbox || manageSandboxAction || disconnectAction ? (
            <>
              {onWakeActiveSandbox ? (
                <Button size="xs" variant="outline" onClick={onWakeActiveSandbox}>
                  {gt`Wake sandbox`}
                </Button>
              ) : null}
              {manageSandboxAction}
              {disconnectAction}
            </>
          ) : undefined,
      });
    } else if (
      !sandboxDispatchBusy &&
      activeEnvironmentUnavailableState !== null &&
      activeSandboxSleepState === "waking"
    ) {
      items.push({
        id: `sandbox-waking:${activeEnvironmentUnavailableState.environmentId}`,
        variant: "default",
        group: "environment",
        icon: (
          <LoaderCircleIcon
            ref={observeVisibleAnimation}
            className="motion-safe:visible-animate-spin text-primary"
          />
        ),
        title: activeSandboxDisplayName
          ? gt`Waking sandbox ${{ sandbox: activeSandboxDisplayName }}…`
          : gt`Waking sandbox…`,
        actions: manageSandboxAction,
      });
    } else if (
      !sandboxDispatchBusy &&
      activeEnvironmentUnavailableState !== null &&
      activeSandboxSleepState === "deleted"
    ) {
      items.push({
        id: `sandbox-deleted:${activeEnvironmentUnavailableState.environmentId}`,
        variant: "error",
        group: "environment",
        icon: <BoxIcon className="text-error-foreground" />,
        title: activeSandboxDisplayName
          ? gt`Sandbox ${{ sandbox: activeSandboxDisplayName }} was deleted`
          : gt`Sandbox was deleted`,
        description: gt`This chat is read-only because its sandbox no longer exists.`,
        actions: disconnectAction,
      });
    } else if (showUnavailableBanner) {
      items.push({
        id: `environment-unavailable:${activeEnvironmentUnavailableState.environmentId}`,
        variant: unavailableConnection.phase === "error" ? "error" : "warning",
        group: "environment",
        icon: <WifiOffIcon />,
        title: awaitingApproval
          ? gt`${{ environment: activeEnvironmentUnavailableState.label }} is waiting to approve this device`
          : signInMissing
            ? gt`S3 Connect sign-in did not load`
            : environmentReconnecting
              ? gt`${{ environment: activeEnvironmentUnavailableState.label }} is reconnecting`
              : gt`${{ environment: activeEnvironmentUnavailableState.label }} is offline`,
        description: awaitingApproval ? (
          (unavailableConnection.error ?? undefined)
        ) : signInMissing ? (
          gt`Reload to reconnect ${{ environment: activeEnvironmentUnavailableState.label }}.`
        ) : activeEnvironment ? (
          <ConnectionDiagnosisHeadline environment={activeEnvironment} />
        ) : undefined,
        // Actions are right-aligned, so the retry button stays last and stays mounted: Disconnect
        // appearing later or an attempt starting must never slide Disconnect under the cursor.
        actions: (
          <>
            {onWakeActiveSandbox && !awaitingApproval ? (
              <Button
                size="xs"
                variant="outline"
                disabled={sandboxDispatchBusy}
                onClick={onWakeActiveSandbox}
              >
                {gt`Wake sandbox`}
              </Button>
            ) : null}
            {manageSandboxAction}
            {disconnectAction}
            <Button
              size="xs"
              variant="ghost"
              disabled={!signInMissing && unavailableConnection.phase === "connecting"}
              onClick={() =>
                signInMissing
                  ? retryClerkLoad()
                  : void handleReconnectActiveEnvironmentStable(
                      activeEnvironmentUnavailableState.environmentId,
                    )
              }
            >
              {signInMissing ? gt`Reload` : environmentReconnecting ? gt`Retry now` : gt`Reconnect`}
            </Button>
          </>
        ),
      });
    }
    // An available update is offered by the sidebar's update pill; the composer only shows one
    // that is running or failed, since either explains what this thread's server is doing.
    if (
      !automaticEnvironment &&
      serverUpdateEnvironmentId &&
      serverUpdateState.status !== "idle" &&
      !serverUpdateFailureDismissed
    ) {
      const updateFailed = serverUpdateState.status === "failed";
      items.push({
        id: `server-version:${serverUpdateEnvironmentId}`,
        variant: updateFailed ? "error" : "default",
        group: "environment",
        icon: <ComposerServerUpdateIcon status={serverUpdateState.status} />,
        title:
          versionMismatchServerName !== null
            ? updateFailed
              ? gt`Could not update ${{ environment: versionMismatchServerName }} server`
              : gt`Updating ${{ environment: versionMismatchServerName }} server`
            : updateFailed
              ? gt`Could not update server`
              : gt`Updating server`,
        description:
          serverUpdateState.status === "failed" ? (
            <ServerUpdateErrorText message={serverUpdateFailureText(serverUpdateState, messages)} />
          ) : (
            serverUpdateStageLabel(serverUpdateState.stage, messages)
          ),
        actions: !updateFailed ? (
          disconnectAction
        ) : !versionMismatch ||
          refusedUpdateReason(serverConfig, versionMismatch.clientVersion) !== null ||
          (versionMismatchSelfUpdate === "desktop-managed" &&
            !versionMismatchDesktopAppUpdate) ? undefined : (
          <ServerUpdateAction
            environmentId={serverUpdateEnvironmentId}
            serverLabel={versionMismatchServerLabel}
            selfUpdate={versionMismatchSelfUpdate}
            installation={versionMismatchInstallation}
            desktopAppUpdate={versionMismatchDesktopAppUpdate}
            targetVersion={versionMismatch.clientVersion}
            label={gt({ context: "verb, retries the server update" })`Retry`}
            variant="ghost"
          />
        ),
        ...(updateFailed
          ? {
              dismissLabel: gt`Dismiss update notice`,
              onDismiss: () => {
                dismissServerUpdateFailure(serverUpdateState);
                setDismissedServerUpdateState(serverUpdateState);
              },
            }
          : {}),
      });
    }
    if (autoBalanceUpdateBanner) items.push(autoBalanceUpdateBanner);
    return items;
  })() as ComposerBannerStackItem[];
}
