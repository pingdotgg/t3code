import { useAtomValue } from "@effect/atom-react";
import { useAuth } from "@clerk/react";
import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type CloudLinkDesiredState, reconcileCloudLink } from "@t3tools/client-runtime/cloud-link";
import { useState } from "react";
import { useMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";

import { stackedThreadToast } from "../components/ui/toastHelpers";
import { relayFailureReason } from "@t3tools/client-runtime/relay";
import { relayEnvironmentDiscovery } from "../state/relay";
import {
  readEnvironmentCanConfigureRelay,
  readEnvironmentScope,
  useEnvironmentCanConfigureRelay,
} from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { refreshManagedTunnelUsage } from "./managedRelayState";
import {
  linkEnvironment as linkEnvironmentAtom,
  unlinkEnvironment as unlinkEnvironmentAtom,
  updateEnvironmentPreferences as updateEnvironmentPreferencesAtom,
} from "./linkEnvironmentAtoms";
import { readCachedCloudLinkState, useCloudLinkState } from "./cloudLinkState";
import {
  cloudChangeReplacesLink,
  isConnectOn,
  isManagedTunnelActive,
} from "@t3tools/client-runtime/t3-connect-state";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

export function useCloudLinkController(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const { getToken, isSignedIn } = useAuth();
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
  });
  const linkEnvironment = useAtomCommand(linkEnvironmentAtom, {
    reportFailure: false,
  });
  const unlinkEnvironment = useAtomCommand(unlinkEnvironmentAtom, {
    reportFailure: false,
  });
  const updateEnvironmentPreferences = useAtomCommand(updateEnvironmentPreferencesAtom, {
    reportFailure: false,
  });
  const cloudLinkState = useCloudLinkState(environmentId);
  const relayEnvironments = useAtomValue(relayEnvironmentDiscovery.stateValueAtom).environments;
  const relayMachine = environmentId
    ? relayEnvironments.get(environmentId)?.environment
    : undefined;
  const [operationError, setOperationError] = useState<string | null>(null);
  const [tunnelLimit, setTunnelLimit] = useState<number | null>(null);

  const reportUpdateFailure = (cause: unknown, reason?: string) => {
    const message = thrownErrorMessage(cause, m) ?? m(msg("Could not update T3 Connect access."));
    const traceId = findErrorTraceId(cause);
    console.error("[t3-connect] Could not update T3 Connect", { message, traceId, cause });
    setOperationError(traceId ? m(msg`${{ message }} Trace ID: ${{ traceId }}`) : message);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not update T3 Connect")),
        description: reason ?? relayFailureReason(cause, m) ?? message,
        ...(traceId
          ? {
              actionProps: {
                children: m(msg("Copy trace ID")),
                onClick: () => void navigator.clipboard?.writeText(traceId),
              },
              actionVariant: "outline",
            }
          : {}),
        data: { hideCopyButton: true },
      }),
    );
  };

  const linkData = cloudLinkState.data;
  const linkRevoked = linkData?.linkRevoked ?? false;
  const connectOn = linkData ? isConnectOn(linkData, relayMachine) : false;
  const connectOutOfSync = linkData !== null && !connectOn && isConnectOn(linkData, undefined);
  const managedTunnelActive = linkData
    ? isManagedTunnelActive(linkData, relayMachine?.endpoint.providerKind)
    : false;
  const publishAgentActivity = cloudLinkState.data?.publishAgentActivity ?? false;
  const holdWebhooksWhileOffline = cloudLinkState.data?.holdWebhooksWhileOffline ?? false;
  const linked = !linkRevoked && (cloudLinkState.data?.linked ?? false);
  const canConfigureRelay = useEnvironmentCanConfigureRelay(environmentId);
  const needsRelayConfiguration = (desired: CloudLinkDesiredState) =>
    !canConfigureRelay &&
    linkData !== null &&
    cloudChangeReplacesLink(linkData, relayMachine, desired);

  const reconcileCloudState = async (
    desired: CloudLinkDesiredState,
    /** This client is connected through the tunnel that `desired` removes. */
    throughTunnel = false,
  ): Promise<boolean> => {
    setOperationError(null);
    setTunnelLimit(null);
    const target = cloudLinkState.target;
    if (!target) {
      reportUpdateFailure(new Error(m(msg("Choose an environment first."))));
      return false;
    }
    const change = await reconcileCloudLink(
      { environmentId: target.environmentId, desired, relayMachine, throughTunnel },
      {
        resolve: m,
        hasScope: (scope) => readEnvironmentScope(target.environmentId, scope),
        canConfigureRelay: () => readEnvironmentCanConfigureRelay(target.environmentId),
        readState: () => readCachedCloudLinkState(target),
        refreshState: cloudLinkState.refresh,
        readClerkToken: () => getToken(resolveRelayClerkTokenOptions()),
        link: linkEnvironment,
        unlink: unlinkEnvironment,
        updatePreferences: updateEnvironmentPreferences,
        refreshRelayEnvironments,
        onTunnelsChanged: refreshManagedTunnelUsage,
      },
    );
    if (change.kind === "saved") setTunnelLimit(change.tunnelLimitReached);
    // The caller shows an upgrade prompt instead of an error.
    else if (change.kind === "tunnel-limit") setTunnelLimit(change.maxTunnels);
    else if (change.kind === "failed") {
      reportUpdateFailure(change.cause, change.reason === undefined ? undefined : m(change.reason));
    }
    return change.kind === "saved";
  };

  return {
    isSignedIn,
    linkState: cloudLinkState,
    linked,
    linkRevoked,
    connectOn,
    connectOutOfSync,
    managedTunnelActive,
    publishAgentActivity,
    holdWebhooksWhileOffline,
    operationError,
    tunnelLimit,
    needsRelayConfiguration,
    reconcileCloudState,
  };
}
