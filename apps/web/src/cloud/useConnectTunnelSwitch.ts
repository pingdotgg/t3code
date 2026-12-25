import { useAtomValue } from "@effect/atom-react";
import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { toastManager } from "../components/ui/toast";
import { stackedThreadToast } from "../components/ui/toastHelpers";
import { relayEnvironmentDiscovery } from "../state/relay";
import { useAtomCommand } from "../state/use-atom-command";
import { switchEnvironmentTunnel } from "./linkEnvironmentAtoms";
import { refreshManagedTunnelUsage } from "./managedRelayState";
import { relayFailureReason } from "@t3tools/client-runtime/relay";

/** Turns machines' tunnels on and off, and remembers which machine is waiting for a free one. */
export function useConnectTunnelSwitch() {
  const gt = useGT();
  const m = useMessages();
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  const runSwitch = useAtomCommand(switchEnvironmentTunnel, { reportFailure: false });
  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });
  const [pendingId, setPendingId] = useState<EnvironmentId | null>(null);
  const [limitReached, setLimitReached] = useState<{
    readonly environmentId: EnvironmentId;
    readonly limit: number;
  } | null>(null);

  const switchTunnel = async (input: {
    readonly environmentId: EnvironmentId;
    readonly enabled: boolean;
    readonly insteadOf?: EnvironmentId;
  }): Promise<boolean> => {
    if (accountId === null || pendingId !== null) return false;
    setPendingId(input.environmentId);
    setLimitReached(null);
    const result = await runSwitch({ accountId, ...input });
    setPendingId(null);
    // Making room can succeed before the new tunnel fails, so refresh on every exit.
    refreshManagedTunnelUsage();
    void refreshDiscovery();
    if (result._tag === "Success") {
      if (result.value._tag === "Switched") return true;
      setLimitReached({ environmentId: input.environmentId, limit: result.value.limit });
      return false;
    }
    if (isAtomCommandInterrupted(result)) return false;
    const cause = squashAtomCommandFailure(result);
    const traceId = findErrorTraceId(cause);
    const message = thrownErrorMessage(cause, m) ?? gt`Try again in a moment.`;
    console.error("[t3-connect] Could not change a tunnel", { message, traceId, cause });
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: input.enabled ? gt`Could not turn on the tunnel` : gt`Could not turn off the tunnel`,
        description: relayFailureReason(cause, m) ?? message,
        ...(traceId
          ? {
              actionProps: {
                children: gt`Copy trace ID`,
                onClick: () => void navigator.clipboard?.writeText(traceId),
              },
              actionVariant: "outline",
            }
          : {}),
        data: { hideCopyButton: true },
      }),
    );
    return false;
  };

  return {
    switchTunnel,
    pendingId,
    limitReached,
    dismissLimit: () => setLimitReached(null),
  };
}

export type ConnectTunnelSwitch = ReturnType<typeof useConnectTunnelSwitch>;
