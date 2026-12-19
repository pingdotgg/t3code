import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  type CouncilMessage,
  type CouncilParticipant,
  type CouncilSessionId,
  type CouncilSessionSnapshot,
  type EnvironmentId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import { ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import {
  councilGetSession,
  councilLoopApprovePlan,
  councilLoopResolve,
  councilResolveHandoff,
} from "../../state/council";
import { useProject, useThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { ApprovalText } from "./ApprovalText";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { runtimeModeConfig, runtimeModeOptions } from "./runtimeModeConfig";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  collectCouncilModelOptions,
  COUNCIL_FINDING_DISPOSITION_LABELS,
  COUNCIL_FINDING_SEVERITY_LABELS,
  COUNCIL_MODE_LABELS,
  COUNCIL_PARTICIPANT_ROLE_LABELS,
  COUNCIL_PARTICIPANT_STATUS_LABELS,
  COUNCIL_SESSION_STATUS_LABELS,
  councilStatusBadgeVariant,
  extractLoopGate,
  readMetadataDiffSummary,
  readMetadataString,
} from "./councilPanel.logic";

function MessageMetadataDetails(props: { readonly message: CouncilMessage }) {
  const worktreePath = readMetadataString(props.message.metadata, "worktreePath");
  const branch = readMetadataString(props.message.metadata, "branch");
  const planSha256 = readMetadataString(props.message.metadata, "planSha256");
  const inspectionSha256 = readMetadataString(props.message.metadata, "inspectionSha256");
  const diffSummary = readMetadataDiffSummary(props.message.metadata);

  if (!worktreePath && !branch && !planSha256 && !inspectionSha256 && !diffSummary) {
    return null;
  }

  return (
    <div className="mt-2 space-y-1 border-t border-border/60 pt-2 text-2xs text-muted-foreground">
      {worktreePath ? (
        <div className="break-all font-mono">
          <T>
            Worktree: <Var>{worktreePath}</Var>
          </T>
        </div>
      ) : null}
      {branch ? (
        <div className="break-all font-mono">
          <T>
            Branch: <Var>{branch}</Var>
          </T>
        </div>
      ) : null}
      {planSha256 ? (
        <div className="space-y-0.5">
          <div>
            <T>Plan SHA-256</T>
          </div>
          <div className="overflow-x-auto whitespace-nowrap font-mono select-all">{planSha256}</div>
        </div>
      ) : null}
      {inspectionSha256 ? (
        <div className="space-y-0.5">
          <div>
            <T>Inspection SHA-256</T>
          </div>
          <div className="overflow-x-auto whitespace-nowrap font-mono select-all">
            {inspectionSha256}
          </div>
        </div>
      ) : null}
      {diffSummary ? (
        <div className="space-y-1">
          <div>
            <T>
              Diff vs <Var>{diffSummary.baseRef}</Var> (<Var>{diffSummary.changedFileCount}</Var> in
              status)
            </T>
          </div>
          {diffSummary.diffStat.trim().length > 0 ? (
            <pre className="max-h-32 overflow-auto rounded border border-border/60 bg-muted/40 p-2 font-mono text-2xs whitespace-pre-wrap">
              {diffSummary.diffStat.trimEnd()}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SessionApprovalControls(props: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: CouncilSessionSnapshot;
  readonly onUpdated: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const modelOptions = collectCouncilModelOptions(providers);
  const defaultModelKey = modelOptions[0]?.key ?? "";
  const secondModelKey = modelOptions[1]?.key ?? defaultModelKey;

  const canResolveHandoff = useAtomValue(councilResolveHandoff.permissionAtom(props.environmentId));
  const canApprovePlan = useAtomValue(councilLoopApprovePlan.permissionAtom(props.environmentId));
  const canResolveLoop = useAtomValue(councilLoopResolve.permissionAtom(props.environmentId));

  const resolveHandoff = useAtomCommand(councilResolveHandoff, {
    label: "council resolve handoff",
  });
  const approveLoopPlan = useAtomCommand(councilLoopApprovePlan, {
    label: "council loop approve plan",
  });
  const resolveLoop = useAtomCommand(councilLoopResolve, {
    label: "council loop resolve",
  });

  const [note, setNote] = useState("");
  const [baseRef, setBaseRef] = useState("main");
  const [branch, setBranch] = useState("");
  const [builderModelKey, setBuilderModelKey] = useState("");
  const [inspectorModelKey, setInspectorModelKey] = useState("");
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode>("approval-required");
  const [timeoutSeconds, setTimeoutSeconds] = useState("300");
  const [busy, setBusy] = useState(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);

  const { session } = props.snapshot;
  if (session.status !== "waiting_approval") return null;

  const isHandoffGate = session.mode === "handoff";
  const loopGate = extractLoopGate(props.snapshot);
  if (!isHandoffGate && loopGate === null) return null;

  const resolvedBuilderKey = modelOptions.some((o) => o.key === builderModelKey)
    ? builderModelKey
    : defaultModelKey;
  const resolvedInspectorKey = modelOptions.some((o) => o.key === inspectorModelKey)
    ? inspectorModelKey
    : secondModelKey;
  const builderSelection = modelOptions.find((o) => o.key === resolvedBuilderKey)?.selection;
  const inspectorSelection = modelOptions.find((o) => o.key === resolvedInspectorKey)?.selection;
  const modelItems = modelOptions.map((o) => ({ value: o.key, label: o.label }));
  const runtimeModeItems = runtimeModeOptions.map((option) => ({
    value: option,
    label: m(runtimeModeConfig[option].label),
  }));
  const trimmedTimeout = timeoutSeconds.trim();
  const parsedTimeoutSeconds = trimmedTimeout.length === 0 ? null : Number(trimmedTimeout);
  const timeoutValid =
    parsedTimeoutSeconds !== null &&
    Number.isInteger(parsedTimeoutSeconds) &&
    parsedTimeoutSeconds >= 10 &&
    parsedTimeoutSeconds <= 3600;

  const reportFailure = (error: unknown) => {
    const description = thrownErrorMessage(error, m) ?? String(error);
    setDecisionError(description);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not record decision`,
        description,
      }),
    );
  };

  const handleHandoffDecision = async (decision: "approve" | "reject") => {
    if (
      busy ||
      !canResolveHandoff ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    setDecisionError(null);
    setBusy(true);
    const result = await resolveHandoff({
      environmentId: props.environmentId,
      input: {
        sessionId: session.sessionId,
        decision,
        expectedRevision: session.revision,
        ...(note.trim().length > 0 ? { note: note.trim() } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(squashAtomCommandFailure(result));
      return;
    }
    setNote("");
    props.onUpdated();
  };

  const handleLoopPlanDecision = async (decision: "approve" | "reject") => {
    if (
      busy ||
      loopGate?.kind !== "plan" ||
      !canApprovePlan ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    if (
      decision === "approve" &&
      (!builderSelection || !inspectorSelection || !baseRef.trim() || !timeoutValid)
    ) {
      return;
    }
    setDecisionError(null);
    setBusy(true);
    const trimmedNote = note.trim();
    const result = await approveLoopPlan({
      environmentId: props.environmentId,
      input:
        decision === "approve"
          ? {
              sessionId: session.sessionId,
              decision: "approve",
              planSha256: loopGate.planSha256,
              baseRef: baseRef.trim(),
              ...(branch.trim().length > 0 ? { branch: branch.trim() } : {}),
              builderModelSelection: builderSelection!,
              inspectorModelSelection: inspectorSelection!,
              runtimeMode,
              timeoutMs: parsedTimeoutSeconds! * 1000,
              expectedRevision: session.revision,
              ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
            }
          : {
              sessionId: session.sessionId,
              decision: "reject",
              planSha256: loopGate.planSha256,
              expectedRevision: session.revision,
              ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
            },
    });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(squashAtomCommandFailure(result));
      return;
    }
    setNote("");
    props.onUpdated();
  };

  const handleLoopFinalDecision = async (decision: "approve" | "reject") => {
    if (
      busy ||
      loopGate?.kind !== "final" ||
      !canResolveLoop ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    ) {
      return;
    }
    setDecisionError(null);
    setBusy(true);
    const trimmedNote = note.trim();
    const result = await resolveLoop({
      environmentId: props.environmentId,
      input: {
        sessionId: session.sessionId,
        decision,
        inspectionSha256: loopGate.inspectionSha256,
        expectedRevision: session.revision,
        ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      reportFailure(squashAtomCommandFailure(result));
      return;
    }
    setNote("");
    props.onUpdated();
  };

  return (
    <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
      <div className="space-y-1">
        <div className="text-xs font-medium text-foreground">
          {loopGate?.kind === "plan" ? (
            <T>Plan approval required</T>
          ) : (
            <T>Final approval required</T>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          {loopGate?.kind === "plan" ? (
            <T>
              Approving binds the exact plan SHA-256 and runs the builder in an isolated worktree.
            </T>
          ) : (
            <T>
              Approving records your decision and leaves the isolated worktree intact for manual
              merging.
            </T>
          )}
        </p>
      </div>

      {loopGate?.kind === "plan" ? (
        <div className="space-y-3">
          <div className="space-y-0.5 text-2xs text-muted-foreground">
            <div className="font-medium">
              <T>Plan SHA-256</T>
            </div>
            <div className="overflow-x-auto whitespace-nowrap font-mono select-all">
              {loopGate.planSha256}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="council-loop-approve-base">
                <T>Base ref</T>
              </Label>
              <Input
                id="council-loop-approve-base"
                size="sm"
                font="mono"
                value={baseRef}
                onChange={(event) => setBaseRef(event.currentTarget.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="council-loop-approve-branch">
                <T>Branch (optional)</T>
              </Label>
              <Input
                id="council-loop-approve-branch"
                size="sm"
                font="mono"
                value={branch}
                onChange={(event) => setBranch(event.currentTarget.value)}
                placeholder={gt`Auto-generated`}
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="council-loop-approve-builder">
                <T>Builder model</T>
              </Label>
              <Select
                value={resolvedBuilderKey}
                onValueChange={(next) => {
                  if (next !== null) setBuilderModelKey(next);
                }}
                items={modelItems}
              >
                <SelectTrigger
                  id="council-loop-approve-builder"
                  size="sm"
                  aria-label={gt`Builder model`}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {modelItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="council-loop-approve-inspector">
                <T>Inspector model</T>
              </Label>
              <Select
                value={resolvedInspectorKey}
                onValueChange={(next) => {
                  if (next !== null) setInspectorModelKey(next);
                }}
                items={modelItems}
              >
                <SelectTrigger
                  id="council-loop-approve-inspector"
                  size="sm"
                  aria-label={gt`Inspector model`}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {modelItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="council-loop-approve-permissions">
                <T>Permissions</T>
              </Label>
              <Select
                value={runtimeMode}
                onValueChange={(next) => {
                  if (next !== null) setRuntimeMode(next);
                }}
                items={runtimeModeItems}
              >
                <SelectTrigger
                  id="council-loop-approve-permissions"
                  size="sm"
                  aria-label={gt`Permissions`}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {runtimeModeItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="council-loop-approve-timeout">
                <T>Turn timeout (seconds)</T>
              </Label>
              <Input
                id="council-loop-approve-timeout"
                size="sm"
                type="number"
                min={10}
                max={3600}
                value={timeoutSeconds}
                onChange={(event) => setTimeoutSeconds(event.currentTarget.value)}
              />
            </div>
          </div>
        </div>
      ) : loopGate?.kind === "final" ? (
        <div className="space-y-0.5 text-2xs text-muted-foreground">
          <div className="font-medium">
            <T>Inspection SHA-256</T>
          </div>
          <div className="overflow-x-auto whitespace-nowrap font-mono select-all">
            {loopGate.inspectionSha256}
          </div>
        </div>
      ) : null}

      <div className="space-y-1.5">
        <Label htmlFor="council-decision-note">
          <T>Decision note (optional)</T>
        </Label>
        <Textarea
          id="council-decision-note"
          size="sm"
          rows={2}
          value={note}
          onChange={(event) => setNote(event.currentTarget.value)}
          placeholder={gt`Optional rationale for the audit trail`}
        />
      </div>

      {decisionError ? (
        <div className="rounded-md border border-destructive/30 bg-destructive/8 px-2.5 py-2 text-xs text-destructive-foreground">
          {decisionError}
        </div>
      ) : null}

      <div className="flex items-center justify-end gap-2">
        {isHandoffGate ? (
          <>
            <Button
              variant="destructive-outline"
              size="xs"
              disabled={busy || !canResolveHandoff}
              onClick={() => handleHandoffDecision("reject")}
            >
              <T context="verb, reject council hand-off">Reject</T>
            </Button>
            <Button
              size="xs"
              disabled={busy || !canResolveHandoff}
              onClick={() => handleHandoffDecision("approve")}
            >
              <T context="verb, approve council hand-off">Approve</T>
            </Button>
          </>
        ) : loopGate?.kind === "plan" ? (
          <>
            <Button
              variant="destructive-outline"
              size="xs"
              disabled={busy || !canApprovePlan}
              onClick={() => handleLoopPlanDecision("reject")}
            >
              <T>Reject plan</T>
            </Button>
            <Button
              size="xs"
              disabled={
                busy ||
                !canApprovePlan ||
                !builderSelection ||
                !inspectorSelection ||
                !timeoutValid ||
                baseRef.trim().length === 0
              }
              onClick={() => handleLoopPlanDecision("approve")}
            >
              {busy ? <T>Running...</T> : <T>Approve and build</T>}
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="destructive-outline"
              size="xs"
              disabled={busy || !canResolveLoop}
              onClick={() => handleLoopFinalDecision("reject")}
            >
              <T context="verb, reject council loop result">Reject</T>
            </Button>
            <Button
              size="xs"
              disabled={busy || !canResolveLoop}
              onClick={() => handleLoopFinalDecision("approve")}
            >
              <T context="verb, approve council loop result">Approve</T>
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

function ParticipantApprovalBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const shell = useThreadShell({ environmentId: props.environmentId, threadId: props.threadId });
  if (!shell?.hasPendingApprovals) return null;
  return (
    <Badge size="sm" variant="warning">
      <T>Approval needed</T>
    </Badge>
  );
}

function ParticipantApprovalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly roleLabel: string;
  readonly approval: ThreadPendingApproval;
}) {
  const canRespond = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  const [responding, setResponding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { approval } = props;

  return (
    <section
      aria-label={gt`Approval from ${{ title: props.roleLabel }}`}
      className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-xs"
    >
      <p className="mb-2 font-medium text-foreground">
        <T>
          Approval needed from <Var>{props.roleLabel}</Var>
        </T>
      </p>
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 text-warning">
          <T>Provider process is gone. Open the participant thread to recover.</T>
        </p>
      ) : null}
      {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
      {approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={props.environmentId}
          requestId={approval.requestId}
          isResponding={responding}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={async (requestId, decision) => {
            if (!canRespond || responding) return;
            setResponding(true);
            setError(null);
            const result = await respond({
              environmentId: props.environmentId,
              input: { threadId: props.threadId, requestId, decision },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const failure = squashAtomCommandFailure(result);
              setError(
                failure instanceof Error
                  ? failure.message
                  : gt`Failed to submit approval decision.`,
              );
            }
            setResponding(false);
            return result;
          }}
        />
      </div>
      {error !== null ? (
        <p role="alert" className="mt-2 text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function ParticipantPendingApprovalList(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly roleLabel: string;
}) {
  const pending = useAtomValue(
    environmentThreadDetails.pendingRequestsAtom({
      environmentId: props.environmentId,
      threadId: props.threadId,
    }),
  );
  const approvals = pending?.approvals ?? [];
  if (approvals.length === 0) return null;
  return (
    <div className="space-y-2">
      {approvals.map((approval) => (
        <ParticipantApprovalCard
          key={approval.requestId}
          environmentId={props.environmentId}
          threadId={props.threadId}
          roleLabel={props.roleLabel}
          approval={approval}
        />
      ))}
    </div>
  );
}

function ParticipantPendingApprovalsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly participant: CouncilParticipant;
  readonly roleLabel: string;
}) {
  const threadId = props.participant.threadId;
  const shell = useThreadShell(
    threadId === null ? null : { environmentId: props.environmentId, threadId },
  );
  // Subscribe to the participant thread detail only when its shell reports a pending approval.
  if (threadId === null || !shell?.hasPendingApprovals) return null;
  return (
    <ParticipantPendingApprovalList
      environmentId={props.environmentId}
      threadId={threadId}
      roleLabel={props.roleLabel}
    />
  );
}

export function CouncilSessionBody(props: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: CouncilSessionSnapshot;
  readonly onUpdated: () => void;
  readonly onNavigateThread?: () => void;
}) {
  const m = useMessages();
  const { snapshot } = props;
  const project = useProject({
    environmentId: props.environmentId,
    projectId: snapshot.session.projectId,
  });
  const hostThreadRef = {
    environmentId: props.environmentId,
    threadId: snapshot.session.hostThreadId,
  };
  const participantRoleById = new Map(
    snapshot.participants.map((participant) => [participant.participantId, participant.role]),
  );
  const externalParticipants = snapshot.participants.filter(
    (participant) =>
      participant.threadId !== null && participant.threadId !== snapshot.session.hostThreadId,
  );

  return (
    <div className="space-y-4">
      {snapshot.session.failureReason ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-3 text-xs text-destructive-foreground">
          {snapshot.session.failureReason}
        </div>
      ) : null}

      {externalParticipants.map((participant) => {
        const roleLabel = m(COUNCIL_PARTICIPANT_ROLE_LABELS[participant.role]);
        return (
          <ParticipantPendingApprovalsSection
            key={participant.participantId}
            environmentId={props.environmentId}
            participant={participant}
            roleLabel={participant.modelId ? `${roleLabel} (${participant.modelId})` : roleLabel}
          />
        );
      })}

      <SessionApprovalControls
        environmentId={props.environmentId}
        snapshot={snapshot}
        onUpdated={props.onUpdated}
      />

      <div className="space-y-1.5">
        <h4 className="text-xs font-medium text-muted-foreground">
          <T>Participants</T>
        </h4>
        <div className="space-y-1">
          {snapshot.participants.map((participant) => (
            <div
              key={participant.participantId}
              className="flex items-center justify-between gap-2 rounded-md border border-border/60 px-2.5 py-1.5 text-xs"
            >
              <div className="min-w-0 truncate">
                <span className="font-medium">
                  {m(COUNCIL_PARTICIPANT_ROLE_LABELS[participant.role])}
                </span>
                {participant.modelId ? (
                  <span className="ml-1.5 font-mono text-2xs text-muted-foreground">
                    {participant.modelId}
                  </span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {participant.threadId !== null &&
                participant.threadId !== snapshot.session.hostThreadId ? (
                  <>
                    <ParticipantApprovalBadge
                      environmentId={props.environmentId}
                      threadId={participant.threadId}
                    />
                    <Button
                      size="xs"
                      variant="ghost"
                      render={
                        <Link
                          to="/$environmentId/$threadId"
                          params={{
                            environmentId: props.environmentId,
                            threadId: participant.threadId,
                          }}
                          onClick={() => props.onNavigateThread?.()}
                        />
                      }
                    >
                      <ExternalLinkIcon aria-hidden />
                      <T>Open thread</T>
                    </Button>
                  </>
                ) : null}
                <Badge size="sm" variant="outline">
                  {m(COUNCIL_PARTICIPANT_STATUS_LABELS[participant.status])}
                </Badge>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="space-y-1.5">
        <h4 className="text-xs font-medium text-muted-foreground">
          <T>Transcript</T>
        </h4>
        {snapshot.messages.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No messages recorded yet.</T>
          </p>
        ) : (
          <div className="space-y-2">
            {snapshot.messages.map((message) => {
              const role = participantRoleById.get(message.participantId);
              return (
                <div
                  key={message.messageId}
                  className="rounded-md border border-border/60 p-2.5 text-xs"
                >
                  <div className="mb-1 flex items-center justify-between gap-2 text-2xs text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {role ? m(COUNCIL_PARTICIPANT_ROLE_LABELS[role]) : message.participantId}
                    </span>
                    <span>
                      <T>
                        Round <Var>{message.round}</Var>
                      </T>
                    </span>
                  </div>
                  <ChatMarkdown
                    text={message.content}
                    cwd={project?.workspaceRoot}
                    environmentId={props.environmentId}
                    threadRef={hostThreadRef}
                    className="text-xs leading-relaxed"
                  />
                  <MessageMetadataDetails message={message} />
                </div>
              );
            })}
          </div>
        )}
      </div>

      {snapshot.findings.length > 0 ? (
        <div className="space-y-1.5">
          <h4 className="text-xs font-medium text-muted-foreground">
            <T>Findings</T>
          </h4>
          <div className="space-y-2">
            {snapshot.findings.map((finding) => (
              <div
                key={finding.findingId}
                className="rounded-md border border-border/60 p-2.5 text-xs"
              >
                <div className="mb-1 flex flex-wrap items-center gap-1.5">
                  <Badge
                    size="sm"
                    variant={
                      finding.severity === "high"
                        ? "error"
                        : finding.severity === "medium"
                          ? "warning"
                          : "outline"
                    }
                  >
                    {m(COUNCIL_FINDING_SEVERITY_LABELS[finding.severity])}
                  </Badge>
                  <Badge size="sm" variant="secondary">
                    {m(COUNCIL_FINDING_DISPOSITION_LABELS[finding.disposition])}
                  </Badge>
                  {finding.path ? (
                    <span className="font-mono text-2xs text-muted-foreground">{finding.path}</span>
                  ) : null}
                </div>
                <div className="whitespace-pre-wrap text-foreground">{finding.evidence}</div>
                {finding.proposedFix ? (
                  <div className="mt-1 whitespace-pre-wrap text-muted-foreground">
                    <T>
                      Proposed fix: <Var>{finding.proposedFix}</Var>
                    </T>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function CouncilSessionDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly sessionId: CouncilSessionId | null;
  readonly onClose: () => void;
  readonly onSessionChanged: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const snapshotQuery = useEnvironmentQuery(
    props.sessionId === null
      ? null
      : councilGetSession({
          environmentId: props.environmentId,
          input: { sessionId: props.sessionId },
        }),
    m,
  );
  const snapshot = snapshotQuery.data;

  const handleUpdated = () => {
    snapshotQuery.refresh();
    props.onSessionChanged();
  };

  return (
    <Dialog open={props.sessionId !== null} onOpenChange={(open) => !open && props.onClose()}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{snapshot?.session.title ?? gt`Council session`}</DialogTitle>
          <DialogDescription>
            {snapshot ? (
              <span className="flex flex-wrap items-center gap-2">
                <Badge size="sm" variant="outline">
                  {m(COUNCIL_MODE_LABELS[snapshot.session.mode])}
                </Badge>
                <Badge size="sm" variant={councilStatusBadgeVariant(snapshot.session.status)}>
                  {m(COUNCIL_SESSION_STATUS_LABELS[snapshot.session.status])}
                </Badge>
                <span className="text-2xs text-muted-foreground">
                  <T>
                    Revision <Var>{snapshot.session.revision}</Var> · Event{" "}
                    <Var>{snapshot.latestEventSequence}</Var>
                  </T>
                </span>
              </span>
            ) : (
              <T>Inspecting session state and approvals.</T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {snapshotQuery.error ? (
            <p className="text-xs text-destructive-foreground">{snapshotQuery.error}</p>
          ) : null}
          {snapshotQuery.isPending && snapshot === null ? (
            <p className="text-xs text-muted-foreground">
              <T>Loading session...</T>
            </p>
          ) : null}
          {snapshot ? (
            <CouncilSessionBody
              environmentId={props.environmentId}
              snapshot={snapshot}
              onUpdated={handleUpdated}
              onNavigateThread={props.onClose}
            />
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={snapshotQuery.refresh}>
            <RefreshCwIcon aria-hidden />
            <T>Refresh</T>
          </Button>
          <Button variant="outline" size="sm" onClick={props.onClose}>
            <T context="dialog action">Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
