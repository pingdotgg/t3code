import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { Discovery, managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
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
import { useRelayEnvironmentDiscovery } from "../../state/environments";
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
import { Button, InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";
import { stackedThreadToast } from "../ui/toastHelpers";
import { useT3ConnectAccountPage } from "./T3ConnectAccountPages";

/**
 * Removes a T3 Connect environment from this device. When the signed-in account still holds it,
 * the dialog can also remove it from the account, so nobody needs the account page for that.
 */
export function RemoveT3ConnectEnvironmentDialog({
  environmentLabel,
  environmentId,
  onCancel,
  onConfirm,
}: {
  readonly environmentLabel: string | null;
  readonly environmentId: EnvironmentId | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const accountPage = useT3ConnectAccountPage();
  const gt = useGT();
  const m = useMessages();
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  const deregister = useAtomCommand(deregisterManagedRelayEnvironmentCommand, {
    reportFailure: false,
  });
  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });
  const [deregistering, setDeregistering] = useState(false);
  const discovery = useRelayEnvironmentDiscovery();
  const registration = environmentId
    ? Discovery.relayEnvironmentRegistration(discovery, environmentId)
    : "unknown";
  const [shown, setShown] = useState({ label: environmentLabel, registration });
  if (
    environmentLabel !== null &&
    (environmentLabel !== shown.label || registration !== shown.registration)
  ) {
    setShown({ label: environmentLabel, registration });
  }
  const onAccount = shown.registration === "registered" && accountId !== null;
  // The account goes first: if that fails, the machine stays here and the user can try again.
  const removeEverywhere = async () => {
    if (!environmentId || !accountId) return;
    setDeregistering(true);
    const result = await deregister({ accountId, environmentId });
    setDeregistering(false);
    if (result._tag === "Success") {
      refreshManagedTunnelUsage();
      void refreshDiscovery();
      onConfirm();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not deregister server`,
        description:
          relayFailureReason(cause) ??
          thrownErrorMessage(cause, m) ??
          gt`Could not deregister the server.`,
      }),
    );
  };
  const openAccountPage = accountPage.open;
  const accountPageLink = openAccountPage ? (
    <InlineButton
      onClick={() => {
        onCancel();
        openAccountPage();
      }}
    >
      <T>T3 Connect settings</T>
    </InlineButton>
  ) : (
    gt`T3 Connect settings`
  );

  return (
    <>
      <AlertDialog
        open={environmentLabel !== null}
        onOpenChange={(open) => {
          if (!open) onCancel();
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {onAccount ? (
                <T>
                  Remove <Var>{shown.label}</Var>?
                </T>
              ) : (
                <T>
                  Remove <Var>{shown.label}</Var> from this device?
                </T>
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>This forgets its pairing, credentials, and cached threads here.</T>
            </AlertDialogDescription>
            <AlertDialogDescription>
              {onAccount ? (
                <T>
                  It stays on your T3 Connect account unless you remove it there too. That revokes
                  T3 Connect access for every device, removes its managed tunnel, and frees its host
                  space.
                </T>
              ) : shown.registration === "registered" ? (
                <T>
                  It stays on your T3 Connect account and keeps its host space. Deregister it in{" "}
                  <Var>{accountPageLink}</Var> to free it.
                </T>
              ) : shown.registration === "unregistered" ? (
                gt`It's no longer on your T3 Connect account.`
              ) : (
                <T>
                  This doesn't change your T3 Connect account. To deregister it there, use{" "}
                  <Var>{accountPageLink}</Var>.
                </T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant={onAccount ? "destructive-outline" : "destructive"}
              disabled={deregistering}
              onClick={onConfirm}
            >
              <T>Remove from this device</T>
            </Button>
            {onAccount ? (
              <Button
                variant="destructive"
                disabled={deregistering}
                onClick={() => void removeEverywhere()}
              >
                {deregistering ? gt`Removing…` : gt`Remove from T3 Connect too`}
              </Button>
            ) : null}
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      {accountPage.portals}
    </>
  );
}
