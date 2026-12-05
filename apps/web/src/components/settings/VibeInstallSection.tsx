import { useAtomValue } from "@effect/atom-react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";

export function VibeInstallSection({
  environmentId,
  instanceId,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}) {
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const canInstall = useAtomValue(
    serverEnvironment.startProviderInstall.permissionAtom(environmentId),
  );
  const canCancel = useAtomValue(
    serverEnvironment.cancelProviderInstall.permissionAtom(environmentId),
  );
  const query = useEnvironmentQuery(serverEnvironment.providerInstallState(target), useMessages());
  const start = useAtomCommand(serverEnvironment.startProviderInstall);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderInstall);
  const [pending, setPending] = useState(false);
  const installation = query.data;
  const installing = installation?.phase === "downloading";
  const operationId = installation?.operationId;

  async function run(action: () => Promise<unknown>) {
    setPending(true);
    await settlePromise(action);
    setPending(false);
  }

  return (
    <SettingsRow
      title={gt`Vibe runtime`}
      description={
        <span aria-live="polite">
          {query.error ??
            installation?.message ??
            (installation?.phase === "succeeded"
              ? gt`Installed.`
              : gt`Install Vibe with uv on this environment.`)}
        </span>
      }
      control={
        installing && operationId != null ? (
          <Button
            size="sm"
            variant="outline"
            disabled={pending || !canCancel}
            onClick={() =>
              void run(() => cancel({ environmentId, input: { instanceId, operationId } }))
            }
          >
            <T>Cancel</T>
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={
              pending || !canInstall || query.error !== null || installation?.phase === "succeeded"
            }
            onClick={() => void run(() => start(target))}
          >
            <T>Install</T>
          </Button>
        )
      }
    />
  );
}
