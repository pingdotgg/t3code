import { useAuth } from "@clerk/react";
import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthRelayReadScope, AuthRelayWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { tunnelCapFromRefusal } from "@t3tools/contracts/relay";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useEffect, useState } from "react";
import { msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { stackedThreadToast } from "../components/ui/toastHelpers";
import { m } from "../i18n/messages";
import { useRelayEnvironmentDiscovery } from "../state/environments";
import {
  readEnvironmentCanConfigureRelay,
  readEnvironmentScope,
  useEnvironmentCanConfigureRelay,
} from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { linkedToOtherAccount } from "./linkedToOtherAccount";
import {
  readCachedCloudLinkState,
  refreshCloudLinkState,
  useCloudLinkState,
} from "./cloudLinkState";
import type { CloudLinkState } from "./linkEnvironment";
import { refreshT3ChatAccount } from "./t3Chat";
import {
  linkEnvironment as linkEnvironmentAtom,
  setRemoteAccess as setRemoteAccessAtom,
  setWebhookHold as setWebhookHoldAtom,
  unlinkEnvironment as unlinkEnvironmentAtom,
} from "./linkEnvironmentAtoms";

export interface CloudLinkDesiredState {
  /** Remote access: the environment's managed tunnel. */
  readonly managedTunnel: boolean;
  /** Linked to the signed-in account, which publishes its agents to Live agents. */
  readonly publish: boolean;
}

// Provisioning usually settles within a minute or two, but waits out a
// Spacetime outage. Polls back off from 2 s to 30 s while it lasts.
const PROVISIONING_POLL_MS = 2_000;
const PROVISIONING_POLL_MAX_MS = 30_000;

/**
 * Drives an environment's T3 Connect link. Turning remote access on links the
 * machine to the signed-in account through Live agents and starts its managed
 * tunnel; turning it off stops the tunnel but keeps the link. Unlinking drops
 * the machine's account links, which also ends remote access.
 */
export function useCloudLinkController(environmentId: EnvironmentId | null) {
  const { isSignedIn, userId } = useAuth();
  const discovery = useRelayEnvironmentDiscovery();
  const linkEnvironment = useAtomCommand(linkEnvironmentAtom, { reportFailure: false });
  const setRemoteAccessCommand = useAtomCommand(setRemoteAccessAtom, { reportFailure: false });
  const setWebhookHoldCommand = useAtomCommand(setWebhookHoldAtom, { reportFailure: false });
  const unlinkEnvironment = useAtomCommand(unlinkEnvironmentAtom, { reportFailure: false });
  const cloudLinkState = useCloudLinkState(environmentId);
  const canConfigureRelay = useEnvironmentCanConfigureRelay(environmentId);
  const [operationError, setOperationError] = useState<string | null>(null);
  // The account's tunnel cap after the module refused a tunnel at it; callers
  // show an upgrade prompt instead of the error.
  const [tunnelLimit, setTunnelLimit] = useState<number | null>(null);

  const linkData = cloudLinkState.data;
  const linked = linkData?.linked ?? false;
  const managedTunnelActive = linked && (linkData?.remoteAccess ?? false);
  const otherAccount = linkedToOtherAccount({
    data: linkData,
    environmentId,
    userId: isSignedIn ? (userId ?? null) : null,
    discovery,
  });

  // The tunnel comes up in the background, and a failing connector can
  // recover on its own; follow it until it is ready or off. Only polls while
  // this controller is mounted.
  const provisioning =
    linkData?.tunnel.status === "provisioning" || linkData?.tunnel.status === "error";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the environment's link state while its tunnel provisions
  useEffect(() => {
    if (!provisioning || environmentId === null) return;
    let polls = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const delay = Math.min(
        PROVISIONING_POLL_MS * 2 ** Math.min(polls, 5),
        PROVISIONING_POLL_MAX_MS,
      );
      polls += 1;
      timer = setTimeout(() => {
        refreshCloudLinkState({ environmentId });
        schedule();
      }, delay);
    };
    schedule();
    return () => clearTimeout(timer);
  }, [provisioning, environmentId]);

  const reportUpdateFailure = (cause: unknown) => {
    const message = thrownErrorMessage(cause, m) ?? m(msg("Could not update T3 Connect access."));
    const traceId = findErrorTraceId(cause);
    console.error("[t3-connect] Could not update T3 Connect", { message, traceId, cause });
    setOperationError(traceId ? m(msg`${{ message }} Trace ID: ${{ traceId }}`) : message);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not update T3 Connect")),
        description: message,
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

  /** Linking, and turning remote access on or off, need `relay:configure`; unlinking does not. */
  const needsRelayConfiguration = (desired: CloudLinkDesiredState) =>
    !canConfigureRelay &&
    (desired.managedTunnel || (desired.publish && (!linked || managedTunnelActive)));

  const settle = async <E>(
    result: AtomCommandResult<CloudLinkState | null, E>,
  ): Promise<boolean> => {
    // A failure may follow a partially applied change, so always show what
    // the environment actually holds now.
    cloudLinkState.refresh();
    // Any change can change the account's tunnel count.
    refreshT3ChatAccount();
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        reportUpdateFailure(squashAtomCommandFailure(result));
      }
      return false;
    }
    // A refusal, such as the account's tunnel limit, comes back as state.
    if (result.value?.tunnel.status === "error") {
      const error = result.value.tunnel.error ?? m(msg("The tunnel reported an error."));
      const limit = tunnelCapFromRefusal(error);
      if (limit === null) reportUpdateFailure(new Error(error));
      else setTunnelLimit(limit);
      return false;
    }
    return true;
  };

  const reconcileCloudState = async (desired: CloudLinkDesiredState): Promise<boolean> => {
    setOperationError(null);
    setTunnelLimit(null);
    const target = cloudLinkState.target;
    if (!target) {
      reportUpdateFailure(new Error(m(msg("Choose an environment first."))));
      return false;
    }
    if (
      !readEnvironmentScope(target.environmentId, AuthRelayReadScope) ||
      !readEnvironmentScope(target.environmentId, AuthRelayWriteScope)
    ) {
      reportUpdateFailure(
        new Error(
          m(msg("This connection needs permission to view and manage T3 Connect settings.")),
        ),
      );
      return false;
    }
    if (!desired.managedTunnel && !desired.publish) {
      return settle(await unlinkEnvironment({ target }));
    }
    // Decide from the state as now read, not as of the last render, and never
    // link from one not read yet, which would read as unlinked.
    const current = readCachedCloudLinkState(target);
    if (current === null) {
      reportUpdateFailure(
        new Error(m(msg("Wait until the current T3 Connect settings can be read."))),
      );
      return false;
    }
    // Remote access always links first, which upgrades the account's view-only
    // link, or adds the account to a machine only signed-out devices linked.
    if (desired.managedTunnel || !current.linked) {
      if (!readEnvironmentCanConfigureRelay(target.environmentId)) {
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
      return settle(
        await linkEnvironment({
          target,
          mode: desired.managedTunnel ? "managed" : "publish_only",
        }),
      );
    }
    if (current.remoteAccess) {
      if (!readEnvironmentCanConfigureRelay(target.environmentId)) {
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
      return settle(await setRemoteAccessCommand({ target, enabled: false }));
    }
    return true;
  };

  return {
    isSignedIn,
    linkState: cloudLinkState,
    linked,
    managedTunnelActive,
    otherAccount,
    operationError,
    tunnelLimit,
    needsRelayConfiguration,
    reconcileCloudState,
    setRemoteAccess: (enabled: boolean) =>
      reconcileCloudState({ managedTunnel: enabled, publish: true }),
    unlink: () => reconcileCloudState({ managedTunnel: false, publish: false }),
    setWebhookHold: async (enabled: boolean) => {
      setOperationError(null);
      const target = cloudLinkState.target;
      if (!target) return false;
      const result = await setWebhookHoldCommand({ target, enabled });
      cloudLinkState.refresh();
      if (result._tag === "Success") return true;
      if (!isAtomCommandInterrupted(result)) reportUpdateFailure(squashAtomCommandFailure(result));
      return false;
    },
  };
}
