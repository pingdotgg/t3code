import { type AccessPairingLink } from "@t3tools/client-runtime/environment-access";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type M, msg, T, useGT, useMessages, Var } from "gt-react";
import { textDirection } from "../../textDirection";
import { useState } from "react";

import { authEnvironment } from "~/state/auth";
import { unverifiedApprovalNote } from "@t3tools/client-runtime/connection";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { describeConnectDeviceClient } from "./ConnectionsSettings.logic";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";

function reportFailure(
  title: string,
  result: Parameters<typeof isAtomCommandInterrupted>[0],
  m: M,
) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description:
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : m(msg("An error occurred.")),
    }),
  );
}

export function ConnectDeviceApprovalSettings({
  environmentId,
  requests,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly requests: ReadonlyArray<AccessPairingLink>;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const approve = useAtomCommand(authEnvironment.approveConnectDevice, { reportFailure: false });
  const deny = useAtomCommand(authEnvironment.revokePairingLink, { reportFailure: false });
  const [busyId, setBusyId] = useState<string | null>(null);

  const run = async (id: string, action: () => Promise<void>) => {
    setBusyId(id);
    await action();
    setBusyId(null);
  };

  return (
    <SettingsSection id="connect-devices" title={gt`T3 Connect devices`}>
      {requests.map((request) => {
        const connectRequest = request.connectDeviceRequest;
        if (!connectRequest) return null;
        const busy = busyId === request.id;
        const unverifiedNote = unverifiedApprovalNote(connectRequest, resolve);
        return (
          <div key={request.id} className={ITEM_ROW_CLASSNAME}>
            <div className={ITEM_ROW_INNER_CLASSNAME}>
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-sm font-medium text-foreground">
                  <T>
                    Waiting for approval ·{" "}
                    <span className="font-mono tabular-nums">
                      <Var>{connectRequest.verificationCode}</Var>
                    </span>
                  </T>
                </p>
                <p className="text-xs text-muted-foreground">
                  <T>
                    <Var>{describeConnectDeviceClient(connectRequest, resolve)}</Var>. Approve only
                    if the device in front of you shows this code.
                  </T>
                </p>
                {unverifiedNote ? (
                  <p className="text-xs text-muted-foreground" dir={textDirection(unverifiedNote)}>
                    {unverifiedNote}
                  </p>
                ) : null}
              </div>
              <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={!canWrite || busy}
                  onClick={() =>
                    void run(request.id, async () => {
                      return reportFailure(
                        gt`Could not deny the device`,
                        await deny({ environmentId, input: { id: request.id } }),
                        resolve,
                      );
                    })
                  }
                >
                  <T>Deny</T>
                </Button>
                <Button
                  size="xs"
                  disabled={!canWrite || busy}
                  onClick={() =>
                    void run(request.id, async () => {
                      return reportFailure(
                        gt`Could not approve the device`,
                        await approve({ environmentId, input: { pairingLinkId: request.id } }),
                        resolve,
                      );
                    })
                  }
                >
                  {busy ? gt`Saving…` : gt`Approve`}
                </Button>
              </div>
            </div>
          </div>
        );
      })}
    </SettingsSection>
  );
}
