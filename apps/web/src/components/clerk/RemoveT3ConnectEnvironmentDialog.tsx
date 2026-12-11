import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import {
  deregisterManagedRelayEnvironmentCommand,
  refreshManagedTunnelUsage,
} from "../../cloud/managedRelayState";
import { relayFailureReason } from "../../cloud/relayFailureReason";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** The account and link the user saw when asking, so a later refresh cannot retarget it. */
export interface RemoveT3ConnectTarget {
  readonly label: string;
  readonly environmentId: EnvironmentId;
  readonly accountId: string;
  readonly linkedAt: string;
}

/**
 * Removes an environment the T3 Connect account lists from the account. This device drops its
 * T3 Connect route once the refreshed listing no longer has it; other routes stay.
 */
export function RemoveT3ConnectEnvironmentDialog({
  target,
  onClose,
}: {
  readonly target: RemoveT3ConnectTarget | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const deregister = useAtomCommand(deregisterManagedRelayEnvironmentCommand, {
    reportFailure: false,
  });
  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });
  const [pending, setPending] = useState(false);
  // Keeps the name while the dialog animates closed.
  const [shownLabel, setShownLabel] = useState(target?.label ?? "");
  if (target !== null && target.label !== shownLabel) setShownLabel(target.label);

  const remove = async () => {
    if (target === null) return;
    const { label, accountId, environmentId, linkedAt } = target;
    setPending(true);
    const result = await deregister({ accountId, environmentId, linkedAt });
    setPending(false);
    if (isAtomCommandInterrupted(result)) return;
    onClose();
    // A failed request may still have removed it, so both lists reload either way.
    void refreshDiscovery();
    refreshManagedTunnelUsage();
    if (result._tag === "Success") {
      toastManager.add(
        result.value
          ? { type: "success", title: gt`Removed ${{ label }} from T3 Connect` }
          : {
              type: "warning",
              title: gt`This list was out of date`,
              description: gt`${{ label }} was already removed or linked again.`,
            },
      );
      return;
    }
    const cause = squashAtomCommandFailure(result);
    const traceId = findErrorTraceId(cause);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not remove ${{ label }} from T3 Connect`,
        description:
          relayFailureReason(cause) ??
          thrownErrorMessage(cause, m) ??
          gt`Check the list and try again if it is still there.`,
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
  };

  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>
              Remove <Var>{shownLabel}</Var> from T3 Connect?
            </T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <T>
              This removes it from every device on your T3 Connect account. Routes found or paired
              through T3 Connect go with it. Other routes on this device stay.
            </T>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" disabled={pending} />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button variant="destructive" disabled={pending} onClick={() => void remove()}>
            {pending ? gt`Removing…` : gt`Remove from T3 Connect`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
