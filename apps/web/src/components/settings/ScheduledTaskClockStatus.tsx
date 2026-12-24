import { presentScheduledTaskService } from "@t3tools/client-runtime/scheduled-task-clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTaskClockStatus } from "@t3tools/contracts/scheduledTask";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, CalendarClockIcon } from "lucide-react";

import { useEnvironmentQueryData } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { Badge } from "../ui/badge";
import { SettingsRow } from "./settingsLayout";

function useClockStatus(environmentId: EnvironmentId) {
  return useEnvironmentQueryData(
    serverEnvironment.scheduledTaskClockLive({ environmentId, input: {} }),
  );
}

function ClockServiceLink({
  status,
  environmentId,
}: {
  readonly status: ScheduledTaskClockStatus;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const view = presentScheduledTaskService(status, useMessages());
  return (
    <Badge
      variant={view.tone === "warning" ? "warning" : "outline"}
      className="max-w-full"
      render={
        <Link
          to="/settings/services"
          search={{ machine: environmentId, project: undefined, checkout: undefined }}
          aria-label={gt`View ${{ service: view.name }} service details: ${{ status: view.connectionLabel }}`}
        />
      }
    >
      <CalendarClockIcon aria-hidden />
      <span className="min-w-0 truncate">{view.name}</span>
      {status.kind === "trogon" ? (
        <>
          <span aria-hidden>·</span>
          <span className="shrink-0">{view.connectionLabel}</span>
        </>
      ) : null}
      <ArrowUpRightIcon aria-hidden />
    </Badge>
  );
}

export function ScheduledTaskClockBadge({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const status = useClockStatus(environmentId);
  return status === null ? null : (
    <ClockServiceLink status={status} environmentId={environmentId} />
  );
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
      description={gt`View service status, connectivity, and configuration.`}
      control={<ClockServiceLink status={status} environmentId={environmentId} />}
    />
  );
}
