import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { latestUsageHost } from "@t3tools/shared/mtalk/usage/host";
import { T, useMessages } from "gt-react";
import { useState } from "react";
import { Button } from "../../components/ui/button";
import { environmentPresentations } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { usageSourceAtoms, usageHostWriterAtom } from "./state";

export function FleetUsage({
  environmentId,
  writerId: fallbackWriterId,
}: {
  readonly environmentId: EnvironmentId;
  readonly writerId: EnvironmentId | undefined;
}) {
  const messages = useMessages();
  const writableId = useAtomValue(usageHostWriterAtom);
  const writerId = writableId ?? fallbackWriterId ?? environmentId;
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const choice = latestUsageHost(presentations);
  const presentation = presentations.get(environmentId);
  const connected = presentation?.connection.phase === "connected";
  const canManage = useAtomValue(usageSourceAtoms.setHost.permissionAtom(writerId));
  const setHost = useAtomCommand(usageSourceAtoms.setHost, { reportFailure: false });
  const clearHost = useAtomCommand(usageSourceAtoms.clearHost, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const writer = presentations.get(writerId)?.serverConfig;
  const supported = writer?.mtalkUsageHostWritable === true;
  const host = choice?.environmentId === environmentId;
  const save = async (clear: boolean) => {
    setBusy(true);
    setError(null);
    const result = clear
      ? await clearHost({ environmentId: writerId, input: undefined })
      : await setHost({ environmentId: writerId, input: { environmentId } });
    setError(usageCommandError(result, messages));
    setBusy(false);
  };
  return (
    <div className="space-y-1">
      <p className="text-2xs text-muted-foreground">
        {connected ? <T>Connected from this device</T> : <T>Not connected from this device</T>}
      </p>
      {host ? (
        <span className="inline-flex rounded-full border border-border px-2 py-0.5 text-2xs">
          <T>Usage host</T>
        </span>
      ) : null}
      {connected ? (
        presentation.serverConfig?.usageLimitSources?.length ? (
          presentation.serverConfig.usageLimitSources.map((source) => (
            <p key={source.id} className="text-2xs text-muted-foreground">
              {source.label}
              {source.error ? ` · ${source.error}` : ""}
            </p>
          ))
        ) : (
          <p className="text-2xs text-muted-foreground">
            <T>No usage sources configured</T>
          </p>
        )
      ) : null}
      {canManage && supported ? (
        <div className="flex gap-2">
          {!host ? (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void save(false)}>
              <T>Make usage host</T>
            </Button>
          ) : (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void save(true)}>
              <T>No usage host</T>
            </Button>
          )}
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
