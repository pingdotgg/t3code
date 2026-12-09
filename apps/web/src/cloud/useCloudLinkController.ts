import { useAtomValue } from "@effect/atom-react";
import { useAuth } from "@clerk/react";
import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthRelayReadScope, AuthRelayWriteScope, type EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import {
  deregisterCleanupOwed,
  deregisterResultText,
  ManagedRelay,
  managedRelaySessionAtom,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { useState } from "react";
import { msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { stackedThreadToast } from "../components/ui/toastHelpers";
import { relayFailureReason } from "./relayFailureReason";
import { relayEnvironmentDiscovery } from "../state/relay";
import {
  readEnvironmentCanConfigureRelay,
  readEnvironmentScope,
  useEnvironmentCanConfigureRelay,
} from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { isCloudEnvironmentLinkError } from "./linkEnvironment";
import {
  deregisterManagedRelayEnvironmentCommand,
  refreshManagedTunnelUsage,
} from "./managedRelayState";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  linkEnvironment as linkEnvironmentAtom,
  unlinkEnvironment as unlinkEnvironmentAtom,
  updateEnvironmentPreferences as updateEnvironmentPreferencesAtom,
} from "./linkEnvironmentAtoms";
import { readCachedCloudLinkState, useCloudLinkState } from "./cloudLinkState";
import { resolveRelayClerkTokenOptions } from "./publicConfig";
import { cloudChangeReplacesLink, isManagedTunnelActive } from "./t3ConnectState";

export interface CloudLinkDesiredState {
  readonly managedTunnel: boolean;
  readonly publish: boolean;
  readonly holdWebhooksWhileOffline?: boolean;
}

/** The account and registration a host Off would also remove, bound once when asked. */
export interface CloudAccountRemoval {
  readonly accountId: string;
  readonly environment: RelayClientEnvironmentRecord;
}

export interface CloudLinkReconcileOptions {
  /**
   * Asked before the last option goes off when that would also remove this host from the
   * signed-in account. Without it, Off only disconnects the host.
   */
  readonly confirmAccountRemoval?: (removal: CloudAccountRemoval) => Promise<boolean>;
}

const isManagedRelayRequestFailedError = Schema.is(ManagedRelay.ManagedRelayRequestFailedError);

/** The account's tunnel cap when the relay refused a new tunnel for being at it. */
function tunnelLimitFromLinkFailure(cause: unknown): number | null {
  if (!isCloudEnvironmentLinkError(cause)) return null;
  const relayCause = cause.cause;
  if (!isManagedRelayRequestFailedError(relayCause)) return null;
  return relayCause.relayError?._tag === "RelayEnvironmentLinkLimitExceededError"
    ? relayCause.relayError.maxTunnels
    : null;
}

export function useCloudLinkController(environmentId: EnvironmentId | null) {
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
  const deregisterEnvironment = useAtomCommand(deregisterManagedRelayEnvironmentCommand, {
    reportFailure: false,
  });
  const updateEnvironmentPreferences = useAtomCommand(updateEnvironmentPreferencesAtom, {
    reportFailure: false,
  });
  const cloudLinkState = useCloudLinkState(environmentId);
  const relayEnvironments = useAtomValue(relayEnvironmentDiscovery.stateValueAtom).environments;
  const relayProviderKind = environmentId
    ? relayEnvironments.get(environmentId)?.environment.endpoint.providerKind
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
        description: reason ?? relayFailureReason(cause) ?? message,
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

  /** The signed-in account and the registration it lists for this host, or null if unknown. */
  const bindAccountRemoval = (target: {
    readonly environmentId: EnvironmentId;
  }): CloudAccountRemoval | null => {
    const accountId = appAtomRegistry.get(managedRelaySessionAtom)?.accountId;
    const environment = relayEnvironments.get(target.environmentId)?.environment;
    const hostAccountId = readCachedCloudLinkState(target)?.cloudUserId;
    if (accountId === undefined || environment?.registrationId === undefined) return null;
    if (hostAccountId !== undefined && hostAccountId !== accountId) return null;
    return { accountId, environment };
  };

  const reportLocalOnly = () => {
    toastManager.add({
      type: "info",
      title: m(msg("Disconnected here only")),
      description: m(
        msg("Your T3 Connect account entry was not changed. To remove it, use Account."),
      ),
    });
  };

  // Shares the account page's conditional removal, so it never removes a newer registration.
  const removeFromAccount = async (bound: CloudAccountRemoval | null) => {
    if (bound === null) {
      reportLocalOnly();
      return;
    }
    const result = await deregisterEnvironment(bound);
    // Drop a reply for an account that signed out or switched while it was in flight.
    if (appAtomRegistry.get(managedRelaySessionAtom)?.accountId !== bound.accountId) return;
    if (isAtomCommandInterrupted(result)) return;
    if (result._tag === "Failure" || result.value.outcome === "unsupported") {
      if (result._tag === "Failure") {
        console.warn("[t3-connect] Account removal was not sent or was refused", {
          cause: squashAtomCommandFailure(result),
        });
      }
      reportLocalOnly();
      return;
    }
    const outcome = result.value;
    const text = deregisterResultText(outcome, bound.environment);
    const traceId = "cause" in outcome ? findErrorTraceId(outcome.cause) : null;
    const cleanupOwed = deregisterCleanupOwed(outcome);
    const toastId = toastManager.add(
      stackedThreadToast({
        type:
          outcome.outcome === "removed"
            ? "success"
            : outcome.outcome === "still_listed" || outcome.outcome === "unconfirmed"
              ? "error"
              : "info",
        title: m(text.title),
        description: m(text.description),
        ...(cleanupOwed
          ? {
              timeout: 0,
              actionProps: {
                children: m(msg("Retry cleanup")),
                onClick: () => {
                  toastManager.close(toastId);
                  void removeFromAccount(bound).then(() => {
                    refreshManagedTunnelUsage();
                    void refreshRelayEnvironments();
                  });
                },
              },
            }
          : traceId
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
  const managedTunnelActive = linkData ? isManagedTunnelActive(linkData, relayProviderKind) : false;
  const managedTunnelOutOfSync =
    linkData !== null && !managedTunnelActive && isManagedTunnelActive(linkData, undefined);
  const publishAgentActivity = cloudLinkState.data?.publishAgentActivity ?? false;
  const holdWebhooksWhileOffline = cloudLinkState.data?.holdWebhooksWhileOffline ?? false;
  const linked = !linkRevoked && (cloudLinkState.data?.linked ?? false);
  const canConfigureRelay = useEnvironmentCanConfigureRelay(environmentId);
  const needsRelayConfiguration = (desired: CloudLinkDesiredState) =>
    !canConfigureRelay &&
    linkData !== null &&
    cloudChangeReplacesLink(linkData, relayProviderKind, desired);

  // True only when the caller should show its own success. A cancelled confirmation, an error,
  // and a last-option Off (which reports its own result here) return false.
  const reconcileCloudState = async (
    desired: CloudLinkDesiredState,
    options?: CloudLinkReconcileOptions,
  ): Promise<boolean> => {
    setOperationError(null);
    setTunnelLimit(null);
    const target = cloudLinkState.target;
    if (!target) {
      reportUpdateFailure(new Error(m(msg("Choose an environment first."))));
      return false;
    }
    const environmentId = target.environmentId;
    const canManageLink = () => {
      if (
        !readEnvironmentScope(environmentId, AuthRelayReadScope) ||
        !readEnvironmentScope(environmentId, AuthRelayWriteScope)
      ) {
        reportUpdateFailure(
          new Error(
            m(msg("This connection needs permission to view and manage T3 Connect settings.")),
          ),
        );
        return false;
      }
      return true;
    };
    const readLinkState = () => {
      const state = readCachedCloudLinkState(target);
      if (state === null) {
        reportUpdateFailure(
          new Error(m(msg("Wait until the current T3 Connect settings can be read."))),
        );
      }
      return state;
    };
    if (!canManageLink()) return false;
    const wantsLink = desired.managedTunnel || desired.publish;
    if (wantsLink && readLinkState() === null) return false;

    // A failed mutation may have partially applied, so refresh server state on every exit.
    if (!wantsLink) {
      // Bound once, before asking, so a list refresh while the dialog is open cannot change it.
      const confirmAccountRemoval = options?.confirmAccountRemoval;
      const bound = confirmAccountRemoval ? bindAccountRemoval(target) : null;
      if (confirmAccountRemoval && bound !== null) {
        if (!(await confirmAccountRemoval(bound))) return false;
        // The local unlink is not conditional, so an old confirmation must not disconnect a
        // replacement. Read the current state, not this render's.
        const accountNow = appAtomRegistry.get(managedRelaySessionAtom)?.accountId;
        const hostAccountNow = readCachedCloudLinkState(target)?.cloudUserId;
        if (
          accountNow !== bound.accountId ||
          (hostAccountNow !== undefined && hostAccountNow !== bound.accountId)
        ) {
          toastManager.add({
            type: "info",
            title: m(msg("The T3 Connect account changed before the server was deregistered.")),
          });
          return false;
        }
        const listedNow = appAtomRegistry
          .get(relayEnvironmentDiscovery.stateValueAtom)
          .environments.get(environmentId)?.environment;
        if (
          listedNow !== undefined &&
          listedNow.registrationId !== bound.environment.registrationId
        ) {
          const text = deregisterResultText({ outcome: "stale" }, listedNow);
          toastManager.add({
            type: "info",
            title: m(text.title),
            description: m(text.description),
          });
          return false;
        }
        if (!canManageLink()) return false;
      }
      // The local disconnect needs no account, token or relay, and always runs first.
      const unlinkResult = await unlinkEnvironment({ target });
      if (unlinkResult._tag === "Failure") {
        if (!isAtomCommandInterrupted(unlinkResult)) {
          reportUpdateFailure(squashAtomCommandFailure(unlinkResult));
        }
        refreshManagedTunnelUsage();
        cloudLinkState.refresh();
        await refreshRelayEnvironments();
        return false;
      }
      await removeFromAccount(bound);
      refreshManagedTunnelUsage();
      cloudLinkState.refresh();
      await refreshRelayEnvironments();
      return false;
    } else {
      const tokenResult = await settlePromise(() => getToken(resolveRelayClerkTokenOptions()));
      if (!canManageLink()) return false;
      const currentLinkState = readLinkState();
      if (currentLinkState === null) return false;
      if (tokenResult._tag === "Failure") {
        reportUpdateFailure(squashAtomCommandFailure(tokenResult));
        return false;
      }
      const clerkToken = tokenResult.value;
      if (!clerkToken) {
        reportUpdateFailure(new Error(m(msg("Sign in to T3 Connect before enabling this."))));
        return false;
      }
      if (cloudChangeReplacesLink(currentLinkState, relayProviderKind, desired)) {
        if (!readEnvironmentCanConfigureRelay(environmentId)) {
          reportUpdateFailure(
            new Error(
              m(
                msg(
                  "This connection needs the relay configuration permission to configure T3 Connect.",
                ),
              ),
            ),
          );
          return false;
        }
        const linkResult = await linkEnvironment({
          target,
          clerkToken,
          mode: desired.managedTunnel ? "managed" : "publish_only",
        });
        // Any link attempt can change the account's tunnel count.
        refreshManagedTunnelUsage();
        if (linkResult._tag === "Failure") {
          if (!isAtomCommandInterrupted(linkResult)) {
            const cause = squashAtomCommandFailure(linkResult);
            // The caller shows an upgrade prompt instead of an error.
            const limit = tunnelLimitFromLinkFailure(cause);
            if (limit === null) reportUpdateFailure(cause);
            else setTunnelLimit(limit);
          }
          cloudLinkState.refresh();
          return false;
        }
      }
      if (!canManageLink() || readLinkState() === null) {
        cloudLinkState.refresh();
        return false;
      }
      const prefResult = await updateEnvironmentPreferences({
        target,
        publishAgentActivity: desired.publish,
        ...(desired.holdWebhooksWhileOffline === undefined
          ? {}
          : { holdWebhooksWhileOffline: desired.holdWebhooksWhileOffline }),
      });
      if (prefResult._tag === "Failure") {
        if (!isAtomCommandInterrupted(prefResult)) {
          reportUpdateFailure(squashAtomCommandFailure(prefResult));
        }
        cloudLinkState.refresh();
        return false;
      }
    }

    cloudLinkState.refresh();
    const refreshResult = await refreshRelayEnvironments();
    if (refreshResult._tag === "Failure" && !isAtomCommandInterrupted(refreshResult)) {
      reportUpdateFailure(squashAtomCommandFailure(refreshResult));
      return false;
    }
    return true;
  };

  return {
    isSignedIn,
    linkState: cloudLinkState,
    linked,
    linkRevoked,
    managedTunnelActive,
    managedTunnelOutOfSync,
    publishAgentActivity,
    holdWebhooksWhileOffline,
    operationError,
    tunnelLimit,
    needsRelayConfiguration,
    reconcileCloudState,
  };
}
