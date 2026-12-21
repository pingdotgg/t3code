import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  type ContinuitySnapshotResult,
  type EnvironmentId,
  type McpApprovalRecord,
  type AttentionItem,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { AlertTriangleIcon, CheckCircle2Icon, PlayIcon, ShieldAlertIcon } from "lucide-react";
import { useState } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { controlPlaneEnvironment } from "../../state/controlPlane";
import { type EnvironmentQueryView, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { formatIsoShort, parseStretchContinuePayload } from "./ControlPlaneSettings.logic";
import {
  ArgumentPreview,
  failureDescription,
  Initiator,
  OpenThread,
  QueryNotice,
  RefreshButton,
} from "./ControlPlaneShared";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function ControlPlaneInbox({
  environmentId,
  onDecision,
}: {
  readonly environmentId: EnvironmentId;
  readonly onDecision: () => void;
}) {
  const gt = useGT();
  const [limit, setLimit] = useState(50);
  const attention = useEnvironmentQuery(
    controlPlaneEnvironment.attentionList({ environmentId, input: { limit } }),
  );
  const approvals = useEnvironmentQuery(
    controlPlaneEnvironment.mcpApprovalsList({ environmentId, input: { limit } }),
  );
  const continuity = useEnvironmentQuery(
    controlPlaneEnvironment.continuitySnapshot({ environmentId, input: { includeClosed: false } }),
  );
  const pending = attention.isPending || approvals.isPending;
  const ready = attention.isSuccess && approvals.isSuccess && !pending;
  const items = attention.data?.items ?? [];
  const requests = approvals.data?.approvals ?? [];
  const issues: AttentionItem[] = [];
  const questions: AttentionItem[] = [];
  const decisions: AttentionItem[] = [];
  for (const item of items) {
    if (item.kind === "pending_user_input") questions.push(item);
    else if (item.kind === "failed_subagent" || item.kind === "schedule_auto_disabled")
      issues.push(item);
    else if (item.kind !== "pending_mcp_approval" || !approvals.isSuccess) decisions.push(item);
  }
  const boardNeedsYou = continuity.data?.items.some((item) => item.destination === "needs_you");
  const atLimit = items.length === limit || requests.length === limit;
  const refresh = () => {
    attention.refresh();
    approvals.refresh();
    continuity.refresh();
  };
  const renderItem = (item: AttentionItem) => (
    <InboxItem
      key={item.id}
      item={item}
      environmentId={environmentId}
      pending={attention.isPending}
      refresh={refresh}
    />
  );

  return (
    <div className="space-y-6">
      <SettingsSection
        id="control-inbox"
        title={gt`Needs your attention`}
        headerAction={<RefreshButton onClick={refresh} pending={pending || continuity.isPending} />}
      >
        <QueryNotice query={attention} label={gt`Inbox`} />
        <QueryNotice query={approvals} label={gt`Tool approvals`} />
        {ready &&
        !atLimit &&
        questions.length === 0 &&
        decisions.length === 0 &&
        requests.length === 0 ? (
          <div role="status" className="flex items-start gap-3 p-4">
            {boardNeedsYou ? (
              <AlertTriangleIcon aria-hidden className="mt-0.5 size-5 shrink-0 text-warning" />
            ) : (
              <CheckCircle2Icon
                aria-hidden
                className="mt-0.5 size-5 shrink-0 text-muted-foreground"
              />
            )}
            <div className="space-y-1">
              <p className="text-sm font-medium">
                {boardNeedsYou ? <T>Threads need your attention</T> : <T>No pending requests</T>}
              </p>
              <p className="text-sm text-muted-foreground">
                {boardNeedsYou ? (
                  <T>Open the continuity board to review them.</T>
                ) : (
                  <T>Questions, tool approvals and paused runs appear here.</T>
                )}
              </p>
            </div>
          </div>
        ) : null}
        {questions.map(renderItem)}
        {requests.map((approval) => (
          <ApprovalReview
            key={approval.approvalId}
            approval={approval}
            environmentId={environmentId}
            refreshing={approvals.isPending}
            onDecision={() => {
              refresh();
              onDecision();
            }}
          />
        ))}
        {decisions.map(renderItem)}
        {atLimit ? (
          <div className="flex flex-wrap items-center justify-between gap-2 p-4 text-sm text-muted-foreground">
            {gt`Limited to ${{ limit }} items per list. More may be waiting.`}
            {limit === 50 ? (
              <Button variant="outline" size="sm" disabled={pending} onClick={() => setLimit(100)}>
                <T>Show more</T>
              </Button>
            ) : null}
          </div>
        ) : null}
      </SettingsSection>
      <Continuity environmentId={environmentId} query={continuity} />
      {issues.length > 0 ? (
        <SettingsSection title={gt`Recent issues`}>{issues.map(renderItem)}</SettingsSection>
      ) : null}
    </div>
  );
}

function InboxItem({
  item,
  environmentId,
  pending,
  refresh,
}: {
  readonly item: AttentionItem;
  readonly environmentId: EnvironmentId;
  readonly pending: boolean;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const canContinueStretch = useAtomValue(
    controlPlaneEnvironment.stretchContinue.permissionAtom(environmentId),
  );
  const runContinueStretch = useAtomCommand(controlPlaneEnvironment.stretchContinue);
  const payload = parseStretchContinuePayload(item);
  const handleContinueStretch = async () => {
    if (payload === null) return;
    setBusy(true);
    const result = await runContinueStretch({
      environmentId,
      input: {
        stretchId: payload.stretchId,
        pauseToken: payload.pauseToken,
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      refresh();
      if (result.value.continued) {
        toastManager.add({
          type: "success",
          title: gt`Stretch continued`,
          description: result.value.newStretchId ?? payload.stretchId,
        });
      } else {
        toastManager.add({
          type: "warning",
          title: gt`Stretch already continued`,
          description: payload.stretchId,
        });
      }
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not continue stretch`,
        description: failureDescription(result),
      });
    }
  };

  return (
    <div className="space-y-2 p-4 text-sm wrap-anywhere">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="flex min-w-0 items-start gap-2 font-medium">
          {item.severity === "danger" ? (
            <AlertTriangleIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-error" />
          ) : null}
          {item.title}
        </h3>
        <time className="text-xs text-muted-foreground" dateTime={item.createdAt}>
          {formatIsoShort(item.createdAt)}
        </time>
      </div>
      {item.kind !== "pending_user_input" ? (
        <p className="text-muted-foreground">{item.detail}</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {item.kind === "schedule_auto_disabled" ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void navigate({ to: "/settings/scheduled-tasks", search: (prev) => prev })
            }
          >
            <T>Scheduled tasks</T>
          </Button>
        ) : null}
        {item.threadId ? (
          <OpenThread environmentId={environmentId} threadId={item.threadId} />
        ) : null}
        {payload ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!canContinueStretch || busy || pending}
            onClick={() => void handleContinueStretch()}
          >
            <PlayIcon />
            <T>Continue stretch</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function ApprovalReview({
  approval,
  environmentId,
  onDecision,
  refreshing,
}: {
  readonly approval: McpApprovalRecord;
  readonly environmentId: EnvironmentId;
  readonly onDecision: () => void;
  readonly refreshing: boolean;
}) {
  const gt = useGT();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const canDecide = useAtomValue(
    controlPlaneEnvironment.mcpApprovalDecide.permissionAtom(environmentId),
  );
  const canExecute = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const runDecideApproval = useAtomCommand(controlPlaneEnvironment.mcpApprovalDecide);
  const expired = useDeadlinePassed(Date.parse(approval.expiresAt));
  const disabled = busy || refreshing || !canDecide || expired;
  const decide = async (decision: "approve" | "deny") => {
    setBusy(true);
    const result = await runDecideApproval({
      environmentId,
      input: {
        approvalId: approval.approvalId,
        decision,
        ...(note.trim() ? { note: note.trim() } : {}),
      },
    });
    setBusy(false);
    onDecision();
    if (result._tag === "Success") {
      const { status } = result.value;
      const titles = {
        approved: gt`Approval recorded`,
        executed: gt`Approval executed`,
        denied: gt`Approval denied`,
        refused_at_execution: gt`Refused at execution by live policy`,
        expired: gt`Expired`,
        pending: gt`Pending`,
      };
      toastManager.add({
        type:
          status === "approved" || status === "denied" || status === "executed"
            ? "success"
            : "warning",
        title: titles[status],
        description: approval.toolName,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not submit approval decision`,
        description: failureDescription(result),
      });
    }
  };
  return (
    <div className="space-y-2.5 p-4 text-sm wrap-anywhere">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex min-w-0 items-center gap-2 font-mono font-medium">
          <ShieldAlertIcon aria-hidden className="size-4 shrink-0 text-warning" />
          {approval.toolName}
        </h3>
        <span className="text-xs text-muted-foreground">
          {expired ? (
            <T>Expired</T>
          ) : (
            <T>
              Expires <Var>{formatIsoShort(approval.expiresAt)}</Var>
            </T>
          )}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        <Initiator value={approval.initiator} /> · {approval.scopeKey}
      </p>
      <p>
        <strong className="font-medium">
          <T>Why requested</T>
        </strong>{" "}
        · {approval.why}
      </p>
      <p>
        <strong className="font-medium">
          <T>Risk</T>
        </strong>{" "}
        · {approval.counterArgument}
      </p>
      <details>
        <summary className="cursor-pointer font-medium hover:underline">
          <T>Review request</T>
        </summary>
        <div className="mt-3 space-y-3">
          <ArgumentPreview value={approval.redactedArgsPreview} />
          {approval.threadId ? (
            <OpenThread environmentId={environmentId} threadId={approval.threadId} />
          ) : null}
          {!canDecide || !canExecute ? (
            <p className="text-muted-foreground">
              {!canDecide ? gt`Read only` : gt`You can deny this request but cannot execute it.`}
            </p>
          ) : null}
          <Input
            size="sm"
            disabled={disabled}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder={gt`Optional review note`}
            aria-label={gt`Optional review note`}
          />
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => void decide("deny")}
            >
              <T>Deny</T>
            </Button>
            <Button
              size="sm"
              disabled={disabled || !canExecute}
              onClick={() => void decide("approve")}
            >
              <T>Approve & Execute</T>
            </Button>
          </div>
        </div>
      </details>
    </div>
  );
}

function Continuity({
  environmentId,
  query,
}: {
  readonly environmentId: EnvironmentId;
  readonly query: EnvironmentQueryView<ContinuitySnapshotResult>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const [saving, setSaving] = useState(false);

  const snapshot = query.data;
  const canWriteAccess = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings);
  const handleToggleContinuityPause = async (paused: boolean) => {
    setSaving(true);
    const result = await updateServerSettings({
      environmentId,
      input: {
        patch: {
          threadContinuity: { paused },
        },
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      query.refresh();
      toastManager.add({
        type: "success",
        title:
          snapshot?.config.mode !== "pilot"
            ? gt`Saved`
            : paused
              ? gt`Automatic continuity paused`
              : gt`Automatic continuity resumed`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not update continuity settings`,
        description: failureDescription(result),
      });
    }
  };

  const counts = [
    { key: "needs_you", label: gt`Needs you` },
    { key: "can_resume", label: gt`Can resume` },
    { key: "running", label: gt`Running` },
    { key: "waiting", label: gt`Waiting` },
  ];
  return (
    <SettingsSection
      id="control-continuity"
      title={gt`Thread continuity`}
      headerAction={
        <div className="flex flex-wrap items-center gap-1">
          <Button
            size="sm"
            variant="outline"
            onClick={() => void navigate({ to: "/continuity", search: { env: environmentId } })}
          >
            <T>Open board</T>
          </Button>
        </div>
      }
    >
      <QueryNotice query={query} label={gt`Thread continuity`} />
      {snapshot?.partialCoverage ? (
        <p role="status" className="px-4 py-3 text-sm">
          <T>Partial coverage</T> {snapshot.partialCoverageReason}
        </p>
      ) : null}
      {snapshot ? (
        <div className="grid gap-x-3 gap-y-2 px-4 py-3 @min-[16rem]:grid-cols-2 @min-[34rem]:grid-cols-4">
          {counts.map(({ key, label }) => (
            <div key={key} className="flex items-baseline gap-1.5 text-sm wrap-anywhere">
              <span className="font-medium tabular-nums">
                {snapshot.items.filter((item) => item.destination === key).length}
              </span>
              <span className="text-muted-foreground">{label}</span>
            </div>
          ))}
        </div>
      ) : null}
      {snapshot ? (
        <SettingsRow
          title={
            <span className="flex flex-wrap items-center gap-2">
              <T>Pause automatic continuity</T>
              <Badge size="sm" variant="outline">
                {snapshot.config.mode !== "pilot"
                  ? gt`Observe only`
                  : snapshot.config.paused
                    ? gt`Paused`
                    : gt`Active`}
              </Badge>
            </span>
          }
          description={
            snapshot.config.mode === "pilot"
              ? gt`Stops new automatic resumes on this machine. Running threads keep going.`
              : gt`This machine only tracks threads. The pause applies if automatic resumes are enabled.`
          }
          control={
            <Switch
              checked={snapshot.config.paused}
              disabled={!canWriteAccess || saving || query.isPending}
              onCheckedChange={(value) => void handleToggleContinuityPause(value)}
              aria-label={gt`Pause automatic continuity`}
            />
          }
        />
      ) : null}
    </SettingsSection>
  );
}
