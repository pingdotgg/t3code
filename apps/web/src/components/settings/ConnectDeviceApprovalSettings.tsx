import { type AccessPairingLink } from "@t3tools/client-runtime/environment-access";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type M, msg, T, useGT, useMessages } from "gt-react";
import { SmartphoneIcon } from "lucide-react";
import { useState } from "react";

import { authEnvironment } from "~/state/auth";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { describeConnectDeviceClient } from "./ConnectionsSettings.logic";
import { SettingsItem } from "./SettingsItem";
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
    <SettingsSection id="connect-devices" title={gt`Waiting for approval`}>
      {requests.map((request) => {
        const connectRequest = request.connectDeviceRequest;
        if (!connectRequest) return null;
        const busy = busyId === request.id;
        return (
          <SettingsItem
            key={request.id}
            icon={<SmartphoneIcon aria-hidden />}
            name={describeConnectDeviceClient(connectRequest, resolve)}
            badge={
              <span className="shrink-0 font-mono text-sm tabular-nums text-foreground">
                {connectRequest.verificationCode}
              </span>
            }
            status={{ tone: "warning" }}
            detail={gt`Approve only if the device in front of you shows this code.`}
            actions={
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!canWrite || busy}
                  onClick={() =>
                    void run(request.id, async () =>
                      reportFailure(
                        gt`Could not deny the device`,
                        await deny({ environmentId, input: { id: request.id } }),
                        resolve,
                      ),
                    )
                  }
                >
                  <T>Deny</T>
                </Button>
                <Button
                  size="sm"
                  disabled={!canWrite || busy}
                  onClick={() =>
                    void run(request.id, async () =>
                      reportFailure(
                        gt`Could not approve the device`,
                        await approve({ environmentId, input: { pairingLinkId: request.id } }),
                        resolve,
                      ),
                    )
                  }
                >
                  {busy ? gt`Saving…` : gt`Approve`}
                </Button>
              </>
            }
          />
        );
      })}
    </SettingsSection>
  );
}
