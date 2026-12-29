import { useOwnerWindow } from "../../lib/ownerWindow";
import { T, msg, part, plural, useGT, useMessages } from "gt-react";
import * as Atom from "effect/reactivity/Atom";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useStableCallback } from "../../hooks/useStableCallback";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { WifiOffIcon } from "lucide-react";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { environmentCatalog } from "../../connection/catalog";
import { retryClerkLoad } from "../clerk/clerkLoadFailure";
import { ConnectionDiagnosisHeadline } from "../settings/ConnectionDiagnosisDetails";
import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import {
  useEnvironmentDisconnectDelay,
  useEnvironmentStateHeldFor,
} from "../../hooks/useEnvironmentDisconnectDelay";
import { serverEnvironment } from "../../state/server";
import {
  webOutboxFailedCountForEnvironmentAtom,
  webOutboxPendingCountForEnvironmentAtom,
} from "../../state/threadOutbox";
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
  readonly canQueueOffline?: boolean;
  readonly serverConfig: EnvironmentPresentation["serverConfig"] | null;
  readonly hasMultipleRegisteredEnvironments: boolean;
  readonly automaticEnvironment: boolean;
  readonly autoUpdateEnvironments: ReadonlyArray<EnvironmentPresentation>;
}

const ZERO_OUTBOX_COUNT_ATOM = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("web:thread-outbox:zero-count"),
);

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
    canQueueOffline = false,
    serverConfig,
    hasMultipleRegisteredEnvironments,
    automaticEnvironment,
    autoUpdateEnvironments,
  } = input;
  const gt = useGT();
  const messages = useMessages();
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
      ? (activeEnvironment?.label ?? serverConfig?.environment.label ?? activeThreadEnvironmentId)
      : null;
  const versionMismatchServerLabel =
    versionMismatchServerName !== null
      ? gt`${{ environment: versionMismatchServerName }} server`
      : gt({ context: "noun, the T3 Code server" })`server`;
  const serverUpdateEnvironmentId = activeThreadEnvironmentId;
  const versionMismatchSelfUpdate = resolveServerSelfUpdateCapability(serverConfig);
  const versionMismatchInstallation = serverConfig?.environment.capabilities.serverInstallation;
  const versionMismatchDesktopAppUpdate = supportsDesktopAppUpdate(serverConfig);
  const unavailableEnvironmentId = activeEnvironmentUnavailableState?.environmentId ?? null;
  const offlineQueuedCount = useAtomValue(
    unavailableEnvironmentId !== null
      ? webOutboxPendingCountForEnvironmentAtom(unavailableEnvironmentId)
      : ZERO_OUTBOX_COUNT_ATOM,
  );
  const offlineFailedCount = useAtomValue(
    unavailableEnvironmentId !== null
      ? webOutboxFailedCountForEnvironmentAtom(unavailableEnvironmentId)
      : ZERO_OUTBOX_COUNT_ATOM,
  );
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
      activeEnvironmentUnavailableState !== null &&
      unavailableConnection !== null &&
      !suppressUnavailableBanner;
    if (showUnavailableBanner) {
      const offlineQueueNotice =
        offlineQueuedCount > 0 && offlineFailedCount > 0
          ? gt`${plural(
              { queued: offlineQueuedCount },
              {
                one: part`${{ queued: offlineQueuedCount }} message queued until reconnected`,
                other: part`${{ queued: offlineQueuedCount }} messages queued until reconnected`,
              },
            )}; ${plural(
              { failed: offlineFailedCount },
              {
                one: part`${{ failed: offlineFailedCount }} needs retry.`,
                other: part`${{ failed: offlineFailedCount }} need retry.`,
              },
            )}`
          : offlineQueuedCount > 0
            ? gt`${plural(
                { count: offlineQueuedCount },
                {
                  one: part`${{ count: offlineQueuedCount }} message queued until reconnected.`,
                  other: part`${{ count: offlineQueuedCount }} messages queued until reconnected.`,
                },
              )}`
            : offlineFailedCount > 0
              ? gt`${plural(
                  { count: offlineFailedCount },
                  {
                    one: part`${{ count: offlineFailedCount }} queued message needs retry.`,
                    other: part`${{ count: offlineFailedCount }} queued messages need retry.`,
                  },
                )}`
              : canQueueOffline
                ? gt`Messages you send will queue until reconnected.`
                : null;
      items.push({
        id: `environment-unavailable:${activeEnvironmentUnavailableState.environmentId}`,
        variant: unavailableConnection.phase === "error" ? "error" : "warning",
        group: "environment",
        icon: <WifiOffIcon />,
        title: awaitingApproval
          ? gt`${{ environment: activeEnvironmentUnavailableState.label }} is waiting to approve this device`
          : signInMissing
            ? gt`T3 Connect sign-in did not load`
            : environmentReconnecting
              ? gt`${{ environment: activeEnvironmentUnavailableState.label }} is reconnecting`
              : gt`${{ environment: activeEnvironmentUnavailableState.label }} is offline`,
        description: awaitingApproval ? (
          (unavailableConnection.error ?? undefined)
        ) : signInMissing ? (
          gt`Reload to reconnect ${{ environment: activeEnvironmentUnavailableState.label }}.`
        ) : activeEnvironment ? (
          offlineQueueNotice ? (
            <span className="flex flex-col gap-0.5">
              <ConnectionDiagnosisHeadline environment={activeEnvironment} />
              <span>{offlineQueueNotice}</span>
            </span>
          ) : (
            <ConnectionDiagnosisHeadline environment={activeEnvironment} />
          )
        ) : (
          (offlineQueueNotice ?? undefined)
        ),
        // Actions are right-aligned, so the retry button stays last and stays mounted: Disconnect
        // appearing later or an attempt starting must never slide Disconnect under the cursor.
        actions: (
          <>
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
