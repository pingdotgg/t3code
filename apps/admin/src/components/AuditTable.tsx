import type { CabriCodeAuditLog } from "@t3tools/contracts/cabricodeAdmin";
import { Link } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import { Fragment, useState } from "react";

import { useAdmin } from "../lib/admin";
import { cn } from "../lib/utils";
import { TEXT_LINK, UserLink } from "./links";
import { Timestamp } from "./Timestamp";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Cell, EmptyRow, Table } from "./ui/table";

const COLUMNS = ["Details", "Time", "Action", "Actor", "Target", "IP address"];
const TAKES_AWAY = /(revoked|removed|unlinked|banned|deleted|rejected|taken_over)$/u;

function Details({ log }: { readonly log: CabriCodeAuditLog }) {
  const fields = [
    ["Event ID", log.id],
    [
      "Organization ID",
      log.orgId && (
        <Link to="/audit-logs" search={{ org: log.orgId }} className={TEXT_LINK}>
          {log.orgId}
        </Link>
      ),
    ],
    ["Actor ID", log.actorUserId],
    ["User agent", log.userAgent],
  ] as const;
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] content-start gap-x-4 gap-y-1.5 text-xs">
        {fields.map(([label, value]) => (
          <Fragment key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-mono break-all">{value ?? "None"}</dd>
          </Fragment>
        ))}
      </dl>
      <pre
        aria-label="Metadata"
        className="max-h-80 overflow-auto rounded-lg border bg-card p-3 font-mono text-xs"
      >
        {JSON.stringify(log.metadata, null, 2)}
      </pre>
    </div>
  );
}

/** To the account where the reader may open it and it still exists, or else to what they did. */
function Actor({ log: { actorEmail, actorUserId } }: { readonly log: CabriCodeAuditLog }) {
  const { isSuperadmin } = useAdmin();
  if (isSuperadmin && actorEmail !== null) return <UserLink email={actorEmail} />;
  if (actorUserId === null) {
    return actorEmail ?? <span className="text-muted-foreground">Server</span>;
  }
  return (
    <Link
      to="/audit-logs"
      search={{ actorUserId }}
      className={cn(TEXT_LINK, actorEmail === null && "font-mono text-xs")}
    >
      {actorEmail ?? actorUserId}
    </Link>
  );
}

function Row({ log }: { readonly log: CabriCodeAuditLog }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <tr>
        <Cell className="w-10 pr-0">
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Details of ${log.action}`}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <ChevronRightIcon
              aria-hidden
              className={cn("transition-transform", open && "rotate-90")}
            />
          </Button>
        </Cell>
        <Cell>
          <Timestamp value={log.createdAt} />
        </Cell>
        <Cell>
          <Badge mono tone={TAKES_AWAY.test(log.action) ? "danger" : "neutral"}>
            {log.action}
          </Badge>
        </Cell>
        <Cell className="max-w-56 truncate">
          <Actor log={log} />
        </Cell>
        <Cell className="max-w-72 truncate font-mono text-xs">
          {log.targetType === null ? "None" : `${log.targetType}:${log.targetId ?? ""}`}
        </Cell>
        <Cell className="font-mono text-xs">{log.ipAddress ?? "None"}</Cell>
      </tr>
      {open && (
        <tr>
          <td colSpan={COLUMNS.length} className="bg-muted p-4">
            <Details log={log} />
          </td>
        </tr>
      )}
    </>
  );
}

export function AuditTable({ logs }: { readonly logs: ReadonlyArray<CabriCodeAuditLog> }) {
  return (
    <Table label="Audit events" columns={COLUMNS}>
      {logs.length === 0 && <EmptyRow columns={COLUMNS.length}>No events match.</EmptyRow>}
      {logs.map((log) => (
        <Row key={log.id} log={log} />
      ))}
    </Table>
  );
}
