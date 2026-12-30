import type { CabriCodeAdminSandboxQuery } from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeOrgId,
  CabriCodeSandbox,
  CabriCodeSandboxStatus,
} from "@t3tools/contracts/cabricodeCloud";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";

import { callAdmin } from "../../lib/adminApi";
import { sandboxesQuery } from "../../lib/queries";
import { ConfirmButton } from "../ConfirmButton";
import { LoadMore } from "../LoadMore";
import { QueryState } from "../QueryState";
import { Timestamp } from "../Timestamp";
import { Badge, type Tone } from "../ui/badge";
import { Select, type SelectOption } from "../ui/select";
import { Cell, EmptyRow, Table } from "../ui/table";

const COLUMNS = ["Sandbox", "Template", "Requested by", "Status", "Ends", "Environment", ""];
const STATUSES: Record<CabriCodeSandboxStatus, { readonly label: string; readonly tone: Tone }> = {
  provisioning: { label: "Provisioning", tone: "warning" },
  running: { label: "Running", tone: "success" },
  stopping: { label: "Stopping", tone: "warning" },
  stopped: { label: "Stopped", tone: "neutral" },
  failed: { label: "Failed", tone: "danger" },
};
type Filter = NonNullable<CabriCodeAdminSandboxQuery["status"]>;
const FILTERS: ReadonlyArray<SelectOption<Filter | null>> = [
  { value: "active", label: "Active" },
  { value: "stopped", label: "Stopped" },
  { value: "failed", label: "Failed" },
  { value: null, label: "All" },
];

export const forceStopSandbox = (instanceId: string) =>
  callAdmin((client) => client.sandboxesAdmin.stop({ params: { instanceId } }));

/** Rounded up, so that nothing reads as over while it still runs. */
export const timeLeft = (until: string, now: number) => {
  const minutes = Math.ceil((Date.parse(until) - now) / 60_000);
  if (minutes <= 0) return "Any moment";
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60)];
  if (days > 0) return `In ${days} d ${hours} h`;
  return hours > 0 ? `In ${hours} h ${minutes % 60} min` : `In ${minutes} min`;
};

function SandboxRow({
  sandbox,
  now,
}: {
  readonly sandbox: CabriCodeSandbox;
  readonly now: number;
}) {
  const { label, status, stoppedAt, errorMessage } = sandbox;
  const expires = status === "provisioning" || status === "running";
  return (
    <tr>
      <Cell className="min-w-44">
        <div className="max-w-72 truncate font-medium">{label}</div>
        {sandbox.repoUrl && (
          <div className="max-w-72 truncate font-mono text-xs text-muted-foreground">
            {sandbox.repoUrl.replace("https://", "")}
            {sandbox.branch && `#${sandbox.branch}`}
          </div>
        )}
      </Cell>
      <Cell>{sandbox.templateName ?? "Deleted template"}</Cell>
      <Cell>
        <div>{sandbox.requestedByName}</div>
        <div className="text-xs text-muted-foreground">{sandbox.requestedByEmail}</div>
      </Cell>
      <Cell>
        <Badge tone={STATUSES[status].tone} dot>
          {STATUSES[status].label}
        </Badge>
        {errorMessage && (
          <div className="mt-1 line-clamp-3 max-w-xs min-w-40 text-xs wrap-anywhere text-muted-foreground">
            {errorMessage}
          </div>
        )}
      </Cell>
      <Cell className="whitespace-nowrap tabular-nums">
        {expires ? (
          <>
            <div>{timeLeft(sandbox.idleExpiresAt, now)}</div>
            <div className="text-xs text-muted-foreground">
              {sandbox.idleExpiresAt === sandbox.maxExpiresAt
                ? "End of its life"
                : "Unless extended"}
            </div>
          </>
        ) : (
          stoppedAt && <Timestamp value={stoppedAt} />
        )}
      </Cell>
      <Cell>
        {sandbox.environmentId === null ? (
          <span className="text-muted-foreground">None</span>
        ) : (
          <span className="font-mono text-xs wrap-anywhere">{sandbox.environmentId}</span>
        )}
      </Cell>
      <Cell className="text-right">
        {expires && (
          <ConfirmButton
            label="Force stop"
            accessibleLabel={`Force stop ${label}`}
            variant="danger"
            title={`Stop ${label}?`}
            description={`The provisioner takes the machine down. Whatever ${sandbox.requestedByName} has not pushed from it is lost.`}
            successMessage="Sandbox stop requested"
            onConfirm={() => forceStopSandbox(sandbox.id)}
          />
        )}
      </Cell>
    </tr>
  );
}

export function SandboxInstances({ orgId }: { readonly orgId: CabriCodeOrgId }) {
  const [status, setStatus] = useState<Filter | null>("active");
  const sandboxes = useInfiniteQuery(sandboxesQuery({ orgId, status: status ?? undefined }));
  return (
    <section aria-label="Sandbox instances" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="max-w-prose text-muted-foreground">
          A sandbox stops when nobody has extended it for its idle timeout, or at the end of its
          life.
        </p>
        <Select
          label="Status"
          hideLabel
          className="w-36"
          options={FILTERS}
          value={status}
          onChange={setStatus}
        />
      </div>
      <QueryState query={sandboxes}>
        {({ pages }) => {
          const rows = pages.flatMap((page) => page.items);
          return (
            <Table label="Sandbox instances" columns={COLUMNS}>
              {rows.length === 0 && (
                <EmptyRow columns={COLUMNS.length}>
                  {status === "active" ? "No sandbox is active." : "No sandboxes here."}
                </EmptyRow>
              )}
              {rows.map((sandbox) => (
                // The time of the last refresh, which comes often enough for whole minutes.
                <SandboxRow key={sandbox.id} sandbox={sandbox} now={sandboxes.dataUpdatedAt} />
              ))}
            </Table>
          );
        }}
      </QueryState>
      <LoadMore query={sandboxes} />
    </section>
  );
}
