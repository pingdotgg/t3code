import { presentScheduledTaskClock } from "@t3tools/client-runtime/scheduled-task-clock";
import type { EnvironmentId, ScheduledTaskClockStatus } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";

import { useEnvironmentQueryData } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { Badge } from "../ui/badge";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ScheduledRelativeLabel } from "./ScheduledRelativeLabel";
import { SettingsRow } from "./settingsLayout";

// Null on a server that predates the clock status, so callers show nothing.
function useClockStatus(environmentId: EnvironmentId) {
  return useEnvironmentQueryData(
    serverEnvironment.scheduledTaskClockLive({ environmentId, input: {} }),
  );
}

function ClockBadge({ status }: { readonly status: ScheduledTaskClockStatus }) {
  const messages = useMessages();
  const { tone, summary, issues } = presentScheduledTaskClock(status, messages);
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={250}
        closeDelay={100}
        render={<Badge variant={tone === "warning" ? "warning" : "outline"} />}
      >
        {summary}
      </PopoverTrigger>
      <PopoverPopup
        side="bottom"
        align="end"
        tooltipStyle
        className="w-max max-w-80 whitespace-normal"
      >
        <div className="flex flex-col gap-1">
          {status.kind === "local" ? (
            <p>
              <T>Tasks run on this server's own timer.</T>
            </p>
          ) : issues.length === 0 ? (
            <p>
              <T>Timers are in sync.</T>
            </p>
          ) : (
            issues.map((issue) => <p key={issue}>{issue}</p>)
          )}
          {status.kind === "trogon" && status.lastSyncedAt !== undefined ? (
            <p className="text-muted-foreground">
              <T>
                Last synced <ScheduledRelativeLabel value={status.lastSyncedAt} />
              </T>
            </p>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function ScheduledTaskClockBadge({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const status = useClockStatus(environmentId);
  return status === null ? null : <ClockBadge status={status} />;
}

export function ScheduledTaskClockRow({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const status = useClockStatus(environmentId);
  if (status === null) return null;
  return (
    <SettingsRow
      title={gt`Task clock`}
      description={gt`What starts scheduled tasks on this server.`}
      control={<ClockBadge status={status} />}
    />
  );
}
