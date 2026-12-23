import { scheduledUpdateText } from "@t3tools/client-runtime/state/scheduled-update";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerScheduledUpdate } from "@t3tools/contracts/server";
import { ClockIcon, TriangleAlertIcon } from "lucide-react";
import { useGT, useMessages, plural, part } from "gt-react";

import { ScheduledServerUpdate } from "../ScheduledServerUpdate";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarMenuItem } from "../ui/sidebar";

export interface ScheduledUpdateMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly scheduledUpdate: ServerScheduledUpdate;
}

/** Servers that restart into an update once their threads finish. */
export function SidebarScheduledUpdates({
  machines,
}: {
  readonly machines: ReadonlyArray<ScheduledUpdateMachine>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const failed = machines.some(({ scheduledUpdate }) => scheduledUpdate.failure !== undefined);
  // The pill fits about eight letters; the full reason names it for assistive tech and opens on hover.
  const shortLabel = failed ? gt`Failed` : gt`Waiting`;
  const label =
    machines.length === 1
      ? scheduledUpdateText(machines[0]!.scheduledUpdate, messages)
      : failed
        ? gt`Update failed`
        : gt`${plural(
            { count: machines.length },
            {
              one: part`${{ count: machines.length }} machine restarts when idle`,
              other: part`${{ count: machines.length }} machines restart when idle`,
            },
          )}`;
  return (
    <SidebarMenuItem
      data-sidebar-update=""
      className="@container/sidebar-update ms-auto flex min-w-8 flex-1"
    >
      <Popover>
        <PopoverTrigger
          openOnHover
          closeDelay={150}
          render={
            <button
              type="button"
              aria-label={label}
              className="ms-auto flex h-8 w-8 shrink-0 cursor-pointer items-center justify-end rounded-full bg-sidebar-control-surface text-sidebar-foreground outline-hidden ring-ring hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset @min-[5rem]/sidebar-update:w-full"
            />
          }
        >
          <span className="hidden min-w-0 flex-1 truncate ps-3 text-start text-xs @min-[5rem]/sidebar-update:block">
            {shortLabel}
          </span>
          <span className="grid size-8 shrink-0 place-items-center">
            {failed ? (
              <TriangleAlertIcon className="size-4 text-destructive" />
            ) : (
              <ClockIcon className="size-4" />
            )}
          </span>
        </PopoverTrigger>
        <PopoverPopup side="top" align="end" padding="compact" width="sm">
          <div className="flex flex-col gap-3">
            {machines.map(({ environmentId, label: machine, scheduledUpdate }) => (
              <div key={environmentId} className="flex min-w-0 flex-col gap-1">
                <div className="flex items-center justify-between gap-3 text-xs">
                  <span dir="auto" className="truncate font-medium">
                    {machine}
                  </span>
                  <span className="shrink-0 font-mono text-muted-foreground">
                    {scheduledUpdate.targetVersion}
                  </span>
                </div>
                <ScheduledServerUpdate
                  environmentId={environmentId}
                  serverLabel={machine}
                  scheduled={scheduledUpdate}
                />
              </div>
            ))}
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}
