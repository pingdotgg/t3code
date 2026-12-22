import type {
  ControlPlaneMcpAuditListInput,
  ControlPlaneMcpAuditListResult,
  EnvironmentId,
} from "@t3tools/contracts";
import { ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import type { EnvironmentQueryView } from "../../state/query";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { formatIsoShort } from "./ControlPlaneSettings.logic";
import {
  ArgumentPreview,
  Initiator,
  OpenThread,
  QueryNotice,
  RefreshButton,
} from "./ControlPlaneShared";
import { SettingsSection } from "./settingsLayout";

function auditOutcomeBadgeVariant(outcome: string) {
  if (outcome === "denied" || outcome === "failed" || outcome === "refused_at_execution") {
    return "error" as const;
  }
  if (outcome === "ask_pending") return "warning" as const;
  if (outcome === "executed" || outcome === "allowed") return "success" as const;
  return "outline" as const;
}

export function ControlPlaneAudit({
  environmentId,
  query,
  filters,
  onFilter,
}: {
  readonly environmentId: EnvironmentId;
  readonly query: EnvironmentQueryView<ControlPlaneMcpAuditListResult>;
  readonly filters: ControlPlaneMcpAuditListInput;
  readonly onFilter: (filters: ControlPlaneMcpAuditListInput) => void;
}) {
  const gt = useGT();
  const [tool, setTool] = useState("");
  const [thread, setThread] = useState("");
  const filtered = Boolean(filters.threadId || filters.toolName);
  const outcomes = {
    allowed: gt`Allowed`,
    dry_run_allowed: gt`Dry run allowed`,
    denied: gt`Denied`,
    ask_pending: gt`Approval requested`,
    executed: gt`Executed`,
    failed: gt`Failed`,
    refused_at_execution: gt`Refused at execution by live policy`,
  };
  const records = query.data?.records;
  return (
    <SettingsSection
      id="control-audit"
      title={gt`Tool history`}
      headerAction={<RefreshButton pending={query.isPending} onClick={query.refresh} />}
    >
      <form
        className="flex flex-wrap items-center gap-2 p-4"
        onSubmit={(event) => {
          event.preventDefault();
          onFilter({
            ...(tool.trim() ? { toolName: tool.trim() } : {}),
            ...(thread.trim() ? { threadId: ThreadId.make(thread.trim()) } : {}),
          });
        }}
      >
        <div className="min-w-0 flex-1 basis-36">
          <Input
            size="sm"
            placeholder={gt`Tool name`}
            aria-label={gt`Filter audit by tool name`}
            value={tool}
            onChange={(e) => setTool(e.target.value)}
          />
        </div>
        <div className="min-w-0 flex-1 basis-36">
          <Input
            size="sm"
            placeholder={gt`Thread ID`}
            aria-label={gt`Filter audit by thread ID`}
            value={thread}
            onChange={(e) => setThread(e.target.value)}
          />
        </div>
        <Button type="submit" size="sm" variant="outline">
          <T>Filter</T>
        </Button>
        {filtered || thread || tool ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              setTool("");
              setThread("");
              onFilter({});
            }}
          >
            <T>Clear</T>
          </Button>
        ) : null}
        {filtered ? (
          <p className="w-full text-xs wrap-anywhere text-muted-foreground">
            <T>Active filters</T> ·{" "}
            {[filters.toolName, filters.threadId].filter(Boolean).join(" · ")}
          </p>
        ) : null}
      </form>
      <QueryNotice query={query} label={gt`Audit log`} />
      {records?.length === 0 && !query.isPending ? (
        <p role="status" className="p-4 text-sm text-muted-foreground">
          {filtered ? gt`No calls match these filters.` : gt`No tool calls recorded yet.`}
        </p>
      ) : null}
      {records?.map((record) => (
        <details key={record.auditId} className="group p-4 text-sm wrap-anywhere">
          <summary className="cursor-pointer">
            <span className="font-mono font-medium">{record.toolName}</span>{" "}
            <Badge size="sm" variant={auditOutcomeBadgeVariant(record.outcome)}>
              {outcomes[record.outcome]}
            </Badge>
            <span className="mt-1 block text-xs text-muted-foreground">
              <Initiator value={record.initiator} /> · {formatIsoShort(record.occurredAt)}
            </span>
          </summary>
          <div className="mt-3 space-y-3">
            {record.reason ? <p>{record.reason}</p> : null}
            <ArgumentPreview value={record.redactedArgsPreview} />
            {record.matchedRuleId ? (
              <p className="text-xs text-muted-foreground">
                <T>Rule</T> · {record.matchedRuleId}
              </p>
            ) : null}
            {record.threadId ? (
              <div className="flex flex-wrap items-center gap-2">
                <OpenThread environmentId={environmentId} threadId={record.threadId} />
                <code className="text-xs text-muted-foreground">{record.threadId}</code>
              </div>
            ) : null}
          </div>
        </details>
      ))}
      {records?.length === 50 ? (
        <p className="p-4 text-xs text-muted-foreground">
          <T>Showing up to 50 results.</T>
        </p>
      ) : null}
    </SettingsSection>
  );
}
