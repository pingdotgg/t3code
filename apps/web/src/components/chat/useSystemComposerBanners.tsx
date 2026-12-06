import { useAtomValue } from "@effect/atom-react";
import { CircleArrowUpIcon } from "lucide-react";
import { serverUpdateFailureText } from "@l3tools/client-runtime/state/server";
import { serverEnvironment } from "~/state/server";
import { resolveServerConfigVersionMismatch } from "~/versionSkew";
import {
  ServerUpdateAction,
  serverUpdateStageLabel,
  useServerUpdateOffer,
} from "../ServerUpdateAction";
import { ServerUpdatesDialog, useServerUpdateCandidates } from "../ServerUpdatesDialog";
import { T, msg, useGT, useMessages } from "gt-react";
import { thrownErrorMessage } from "@l3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { useStableCallback } from "../../hooks/useStableCallback";
import { type EnvironmentId } from "@l3tools/contracts";
import { type EnvironmentConnectionPresentation } from "@l3tools/client-runtime/connection";
import { useState } from "react";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@l3tools/client-runtime/state/runtime";
import { WifiOffIcon } from "lucide-react";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { environmentCatalog } from "../../connection/catalog";
import { ConnectionDiagnosisHeadline } from "../settings/ConnectionDiagnosisDetails";
import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import {
  useEnvironmentDisconnectDelay,
  useEnvironmentStateHeldFor,
} from "../../hooks/useEnvironmentDisconnectDelay";
import { type EnvironmentPresentation } from "../../state/environments";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { ENVIRONMENT_RECONNECT_WARNING_GRACE_MS } from "../ChatView.logic";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
export type EnvironmentUnavailableState = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: EnvironmentConnectionPresentation;
};

interface SystemComposerBannersInput {
  readonly activeEnvironment: EnvironmentPresentation | null;
  readonly activeEnvironmentUnavailable: boolean;
  readonly activeEnvironmentUnavailableState: EnvironmentUnavailableState | null;
  readonly updateEnvironment: EnvironmentPresentation | null;
  readonly autoUpdateEnvironmentIds: readonly EnvironmentId[];
}

/** Connection and server update banners. */
export function useSystemComposerBanners(input: SystemComposerBannersInput) {
  const {
    activeEnvironment,
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableState,
    updateEnvironment,
    autoUpdateEnvironmentIds,
  } = input;
  const gt = useGT();
  const messages = useMessages();
  const { offer } = useServerUpdateOffer(updateEnvironment);
  const updateState = useAtomValue(
    serverEnvironment.updateStateAtom(updateEnvironment?.environmentId ?? null),
  );
  const autoUpdateCandidates = useServerUpdateCandidates(autoUpdateEnvironmentIds);
  const [autoUpdateDialogOpen, setAutoUpdateDialogOpen] = useState(false);
  const mismatch = resolveServerConfigVersionMismatch(updateEnvironment?.serverConfig, messages);
  const updateNotice =
    updateState.status === "failed"
      ? updateState
      : updateEnvironment === null
        ? null
        : mismatch ||
            offer.kind === "available" ||
            offer.kind === "manual" ||
            offer.kind === "no-permission"
          ? JSON.stringify([
              updateEnvironment.environmentId,
              mismatch?.serverVersion,
              "version" in offer ? offer.version : null,
            ])
          : null;
  const [dismissedUpdateNotices, setDismissedUpdateNotices] = useState<
    ReadonlySet<typeof updateNotice>
  >(() => new Set());
  const navigate = useNavigate();
  const router = useRouter();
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
          title: m(msg("Could not reconnect environment")),
          description: thrownErrorMessage(error, m) ?? m(msg("Failed to reconnect.")),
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
            title: m(msg("Could not disconnect server")),
            description: thrownErrorMessage(error, m) ?? m(msg("Failed to disconnect.")),
          }),
        );
      }
      return;
    }
    // The disconnect can outlast the user's stay on this thread; leave wherever they went since.
    if (router.latestLocation.pathname !== pathname) return;
    void navigate({ to: "/", replace: true });
  };
  const handleDisconnectActiveEnvironmentStable = useStableCallback(
    handleDisconnectActiveEnvironment,
  );
  return (() => {
    const items: ComposerBannerStackItem[] = [];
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
    const suppressUnavailableBanner =
      environmentReconnecting &&
      (updateState.status === "running" || !reconnectWarningGraceElapsed);
    const showUnavailableBanner =
      activeEnvironmentUnavailableState !== null &&
      unavailableConnection !== null &&
      !suppressUnavailableBanner;
    if (showUnavailableBanner) {
      items.push({
        id: `environment-unavailable:${activeEnvironmentUnavailableState.environmentId}`,
        variant: unavailableConnection.phase === "error" ? "error" : "warning",
        group: "environment",
        icon: <WifiOffIcon />,
        title: environmentReconnecting
          ? gt`${{ environment: activeEnvironmentUnavailableState.label }} is reconnecting`
          : gt`${{ environment: activeEnvironmentUnavailableState.label }} is offline`,
        description: activeEnvironment ? (
          <ConnectionDiagnosisHeadline environment={activeEnvironment} />
        ) : undefined,
        actions: (
          <>
            {unavailableConnection.phase !== "connecting" ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  void handleReconnectActiveEnvironmentStable(
                    activeEnvironmentUnavailableState.environmentId,
                  )
                }
              >
                {environmentReconnecting ? gt`Retry now` : gt`Reconnect`}
              </Button>
            ) : null}
            {disconnectAction}
          </>
        ),
      });
    }
    if (
      updateEnvironment &&
      (updateState.status === "running" ||
        (autoUpdateEnvironmentIds.length === 0 &&
          (updateState.status === "failed" || updateEnvironment.connection.phase === "connected") &&
          updateNotice !== null &&
          !dismissedUpdateNotices.has(updateNotice)))
    ) {
      const updateFailed = updateState.status === "failed";
      const updateRunning = updateState.status === "running";
      items.push({
        id: `server-version:${updateEnvironment.environmentId}`,
        variant: updateFailed ? "error" : "default",
        group: "environment",
        icon: <CircleArrowUpIcon />,
        title: updateRunning
          ? gt`Updating server`
          : updateFailed
            ? gt`Could not update server`
            : mismatch
              ? gt`Version mismatch`
              : gt`Update available.`,
        description:
          updateState.status === "running"
            ? serverUpdateStageLabel(updateState.stage, messages)
            : updateState.status === "failed"
              ? serverUpdateFailureText(updateState, messages)
              : (mismatch?.hint ??
                ("version" in offer
                  ? gt`Version ${{ version: offer.version }} is available.`
                  : undefined)),
        actions: updateRunning ? (
          disconnectAction
        ) : (
          <ServerUpdateAction
            environment={updateEnvironment}
            variant="ghost"
            label={
              updateFailed ? gt({ context: "verb, retries the server update" })`Retry` : undefined
            }
          />
        ),
        ...(!updateRunning
          ? {
              dismissLabel: gt`Dismiss update notice`,
              onDismiss: () =>
                setDismissedUpdateNotices((previous) => new Set(previous).add(updateNotice)),
            }
          : {}),
      });
    }
    if (autoUpdateCandidates.length > 0 || autoUpdateDialogOpen) {
      items.push({
        id: "auto-balance-server-updates",
        variant: "default",
        group: "environment",
        icon: <CircleArrowUpIcon />,
        title: gt`Update available.`,
        actions: (
          <ServerUpdatesDialog
            candidates={autoUpdateCandidates}
            label={gt`Server updates`}
            onOpenChange={setAutoUpdateDialogOpen}
          />
        ),
      });
    }
    return items;
  })() as ComposerBannerStackItem[];
}
