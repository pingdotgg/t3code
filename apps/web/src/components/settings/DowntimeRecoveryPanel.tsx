import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, RecoveryLedgerEntry } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

/**
 * Recovery after downtime, mounted only when the lab is on: while off this renders
 * nothing and subscribes to nothing.
 */
export function DowntimeRecoveryGate({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const enabled = useEnvironmentSettings(environmentId, (s) => s.botDowntimeRecoveryEnabled);
  if (!enabled) return null;
  return <DowntimeRecoveryPanel environmentId={environmentId} />;
}

const STATUS_VARIANT = {
  pending: "warning",
  resumed: "success",
  cancelled: "secondary",
  skipped: "outline",
} as const;

const STATUS_LABEL = {
  pending: "Pending",
  resumed: "Resumed",
  cancelled: "Cancelled",
  skipped: "Skipped",
} as const;

const REASON_LABEL = {
  server_offline: "Server offline",
  server_restarted: "Restarted during run",
  bot_disabled: "Bot disabled",
  usage_limit: "Usage limit",
  outside_window: "Outside 12h window",
} as const;

export function DowntimeRecoveryPanel({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const live = useEnvironmentQuery(
    serverEnvironment.downtimeRecoveryLive({ environmentId, input: { includeResolved: true } }),
  );
  const gt = useGT();
  if (live.error) {
    return (
      <p className="px-2 py-1 text-xs text-destructive-foreground" role="alert">
        {gt("Could not load downtime recovery: {error}", { error: live.error })}
      </p>
    );
  }
  const entries = [...(live.data?.entries ?? [])].sort((a, b) =>
    b.detectedAt.localeCompare(a.detectedAt),
  );
  if (entries.length === 0) return null;
  return (
    <div className="space-y-2 px-2 py-2" data-testid="downtime-recovery-panel">
      <p className="text-xs font-medium text-muted-foreground">
        <T>Missed while the server was down</T>
      </p>
      <ul className="space-y-2">
        {entries.map((entry) => (
          <DowntimeRecoveryRow key={entry.id} environmentId={environmentId} entry={entry} />
        ))}
      </ul>
    </div>
  );
}

function DowntimeRecoveryRow({
  environmentId,
  entry,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: RecoveryLedgerEntry;
}) {
  const gt = useGT();
  const canOperate = useAtomValue(
    serverEnvironment.resumeDowntimeRecovery.permissionAtom(environmentId),
  );
  const resume = useAtomCommand(serverEnvironment.resumeDowntimeRecovery, {
    label: "downtime recovery resume",
  });
  const cancel = useAtomCommand(serverEnvironment.cancelDowntimeRecovery, {
    label: "downtime recovery cancel",
  });
  const [busy, setBusy] = useState(false);
  const act = (run: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    void run().finally(() => setBusy(false));
  };
  const scheduled = new Date(entry.scheduledFor).toLocaleString();
  return (
    <li
      className="space-y-1 rounded-lg border border-border/60 px-3 py-2"
      data-testid={`recovery-entry-${entry.status}`}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={STATUS_VARIANT[entry.status]}>{STATUS_LABEL[entry.status]}</Badge>
        <Badge variant="outline">{REASON_LABEL[entry.reason]}</Badge>
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {entry.taskTitle}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        {entry.missedCount > 1
          ? gt("Last of {count} missed occurrences, due {time}", {
              count: entry.missedCount,
              time: scheduled,
            })
          : gt("Missed occurrence due {time}", { time: scheduled })}
      </p>
      <p className="text-xs text-muted-foreground">{entry.reasonDetail}</p>
      <p className="font-mono text-3xs text-muted-foreground/70">{entry.occurrenceKey}</p>
      {entry.status === "pending" ? (
        <div className="flex gap-2 pt-1">
          <Button
            size="xs"
            variant="outline"
            disabled={busy || !canOperate}
            onClick={() => act(() => resume({ environmentId, input: { entryId: entry.id } }))}
          >
            <T>Resume once</T>
          </Button>
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={busy || !canOperate}
            onClick={() => act(() => cancel({ environmentId, input: { entryId: entry.id } }))}
          >
            <T>Cancel</T>
          </Button>
        </div>
      ) : null}
    </li>
  );
}
