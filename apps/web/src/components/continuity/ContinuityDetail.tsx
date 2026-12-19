import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  continuityCauseLabel,
  continuityContractStatusLabel,
  continuityDestinationLabel,
  continuityOwnerLabel,
  continuityReasonDescription,
  continuityReasonLabel,
  type ScopedContinuityThreadItem,
} from "@t3tools/client-runtime/state/thread-continuity";
import type {
  ContinuityDestination,
  ContinuityFeedbackVerdict,
  ThreadContinuityConfig,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { mSource, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  PauseIcon,
  PlayIcon,
  ShieldAlertIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { controlPlaneEnvironment } from "../../state/controlPlane";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatIsoShort } from "../settings/ControlPlaneSettings.logic";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ContinuityContractDialog } from "./ContinuityContractDialog";

function destinationBadgeVariant(destination: ContinuityDestination) {
  if (destination === "can_resume") return "success" as const;
  if (destination === "needs_you") return "warning" as const;
  if (destination === "running") return "info" as const;
  return "outline" as const;
}

function failureText(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const err = squashAtomCommandFailure(result);
  return err instanceof Error ? (thrownErrorMessage(err, mSource) ?? err.message) : String(err);
}

function OnDemandGitStatus({
  environmentId,
  cwd,
}: {
  readonly environmentId: ScopedContinuityThreadItem["environmentId"];
  readonly cwd: string;
}) {
  const statusResult = useAtomValue(
    vcsEnvironment.status({
      environmentId,
      input: { cwd },
    }),
  );

  if (AsyncResult.isInitial(statusResult) || AsyncResult.isWaiting(statusResult)) {
    return (
      <p className="text-xs text-muted-foreground">
        <T>Checking Git status…</T>
      </p>
    );
  }
  if (AsyncResult.isFailure(statusResult)) {
    return (
      <p className="text-xs text-destructive-foreground">
        <T>Could not read Git status for this checkout.</T>
      </p>
    );
  }
  const value = statusResult.value;
  if (!value.isRepo) {
    return (
      <p className="text-xs text-muted-foreground">
        <T>This directory is not a Git repository.</T>
      </p>
    );
  }
  const fileCount = value.workingTree.fileCount ?? value.workingTree.files.length;
  return (
    <div className="space-y-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-2 text-foreground">
        <span className="font-mono">{value.refName ?? "HEAD"}</span>
        {value.headSha ? (
          <span className="font-mono text-muted-foreground">{value.headSha.slice(0, 10)}</span>
        ) : null}
        <Badge variant={value.hasWorkingTreeChanges ? "warning" : "success"} size="sm">
          {value.hasWorkingTreeChanges ? (
            <T>
              <Var>{fileCount}</Var> changed
            </T>
          ) : (
            <T>Clean tree</T>
          )}
        </Badge>
      </div>
      {value.workingTree.files.slice(0, 6).map((file) => (
        <div
          key={file.path}
          className="flex items-center justify-between gap-2 font-mono text-muted-foreground"
        >
          <span className="truncate">{file.path}</span>
          <span className="shrink-0">
            +{file.insertions} −{file.deletions}
          </span>
        </div>
      ))}
    </div>
  );
}

export function ContinuityDetail({
  item,
  config,
  onBack,
  onRefresh,
  onContractSaved,
}: {
  readonly item: ScopedContinuityThreadItem;
  readonly config: ThreadContinuityConfig | null;
  readonly onBack?: () => void;
  readonly onRefresh: () => void;
  readonly onContractSaved?: (threadId: ScopedContinuityThreadItem["threadId"]) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [contractDialogOpen, setContractDialogOpen] = useState(false);
  const [gitExpanded, setGitExpanded] = useState(false);
  const [busy, setBusy] = useState(false);

  const canOperate = useAtomValue(
    controlPlaneEnvironment.continuityContractUpsert.permissionAtom(item.environmentId),
  );
  const admitOnce = useAtomCommand(controlPlaneEnvironment.continuityAdmitOnce);
  const revokeContract = useAtomCommand(controlPlaneEnvironment.continuityContractRevoke);
  const recordFeedback = useAtomCommand(controlPlaneEnvironment.continuityFeedbackRecord);

  const effectiveMode = config?.mode ?? "shadow";

  const handleOpenThread = () => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(item.environmentId, item.threadId)),
    });
  };

  const handleAdmit = async (dryRun: boolean) => {
    setBusy(true);
    const result = await admitOnce({
      environmentId: item.environmentId,
      input: {
        threadId: item.threadId,
        expectedRunId: item.latestRunId,
        dryRun,
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: result.value.accepted ? "success" : "info",
        title: result.value.accepted
          ? gt`Continuation admitted`
          : dryRun
            ? gt`Shadow check recorded`
            : gt`Continuation not admitted`,
        description: m(continuityReasonDescription(result.value.reason)),
      });
      onRefresh();
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not evaluate continuation`,
        description: failureText(result),
      });
    }
  };

  const handleContractStatus = async (status: "active" | "paused" | "revoked") => {
    setBusy(true);
    const result = await revokeContract({
      environmentId: item.environmentId,
      input: { threadId: item.threadId, status },
    });
    setBusy(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title:
          status === "active"
            ? gt`Contract resumed`
            : status === "paused"
              ? gt`Contract paused`
              : gt`Contract revoked`,
        description: gt`Existing files and diffs were left untouched.`,
      });
      onRefresh();
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not update contract`,
        description: failureText(result),
      });
    }
  };

  const handleFeedback = async (verdict: ContinuityFeedbackVerdict) => {
    if (item.lastDecisionId === null) {
      toastManager.add({
        type: "info",
        title: gt`Run Evaluate now first to record a decision before leaving feedback.`,
      });
      return;
    }
    setBusy(true);
    const result = await recordFeedback({
      environmentId: item.environmentId,
      input: { decisionId: item.lastDecisionId, verdict },
    });
    setBusy(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Feedback recorded`,
        description: gt`Permissions and limits were not changed.`,
      });
      onRefresh();
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not save feedback`,
        description: failureText(result),
      });
    }
  };

  return (
    <div className="space-y-5 p-5">
      {onBack !== undefined ? (
        <div className="md:hidden">
          <Button size="sm" variant="ghost" onClick={onBack}>
            <ArrowLeftIcon />
            <T>Back to list</T>
          </Button>
        </div>
      ) : null}

      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={destinationBadgeVariant(item.destination)}>
              {m(continuityDestinationLabel(item.destination))}
            </Badge>
            <Badge variant="outline" size="sm">
              {m(continuityCauseLabel(item.primaryCause))}
            </Badge>
            {item.fromFallback ? (
              <Badge variant="warning" size="sm">
                <T>Local fallback</T>
              </Badge>
            ) : null}
          </div>
          <span className="font-mono text-xs text-muted-foreground">
            {item.environmentLabel}
            {item.projectName ? ` · ${item.projectName}` : ""}
          </span>
        </div>
        <h2 className="text-lg font-semibold tracking-tight text-foreground">{item.title}</h2>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {item.branch ? <span className="font-mono">{item.branch}</span> : null}
          <span>{formatIsoShort(item.lastActivityAt)}</span>
          {item.childCount > 0 ? (
            <span>
              <T>
                <Var>{item.childCount}</Var> child threads
              </T>
            </span>
          ) : null}
          {item.pullRequestCount > 0 ? (
            <span>
              <T>
                <Var>{item.pullRequestCount}</Var> PRs
              </T>
            </span>
          ) : null}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 border-y border-border py-3 sm:grid-cols-4">
        <div>
          <p className="text-xs text-muted-foreground">
            <T>Primary signal</T>
          </p>
          <p className="text-sm font-medium text-foreground">
            {m(continuityReasonLabel(item.primaryReason))}
          </p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">
            <T>Owner</T>
          </p>
          <p className="text-sm font-medium text-foreground">
            {m(continuityOwnerLabel(item.ownerKind))}
          </p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">
            <T>Next step</T>
          </p>
          <p className="truncate text-sm font-medium text-foreground">
            {item.nextStepLabel ?? gt`Not defined`}
          </p>
        </div>
        <div>
          <p className="text-xs text-muted-foreground">
            <T>Auto-resumes</T>
          </p>
          <p className="font-mono text-sm font-medium text-foreground">
            {item.contract === null
              ? "-"
              : `${item.contract.attemptsUsed}/${Math.min(
                  item.contract.maxAutoResumes,
                  config?.maxAutoResumesPerObjective ?? item.contract.maxAutoResumes,
                )}`}
          </p>
        </div>
      </div>

      <div className="space-y-2 rounded-lg bg-muted/50 p-4">
        <h3 className="text-sm font-semibold text-foreground">
          <T>Why this destination?</T>
        </h3>
        <p className="text-sm text-foreground/90">
          {m(continuityReasonDescription(item.primaryReason))}
        </p>
        {item.secondaryReasons.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {item.secondaryReasons.map((reason) => (
              <Badge key={reason} variant="outline" size="sm">
                {m(continuityReasonLabel(reason))}
              </Badge>
            ))}
          </div>
        ) : null}
        {item.destination === "can_resume" && item.pilotBlockReason !== null ? (
          <p className="pt-1 text-xs text-muted-foreground">
            <T>
              Held back from auto-dispatch:{" "}
              <Var>{m(continuityReasonLabel(item.pilotBlockReason))}</Var>
            </T>
          </p>
        ) : null}
      </div>

      {item.workspace !== null && item.workspace.sharedWithThreadIds.length > 0 ? (
        <Alert variant="warning">
          <ShieldAlertIcon />
          <AlertTitle>
            <T>Checkout collision detected</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              <Var>{item.workspace.sharedWithThreadIds.length}</Var> other active thread(s) point to
              the same canonical Git directory. Move work into isolated worktrees before resuming.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={handleOpenThread}>
          <ExternalLinkIcon />
          <T>Open thread</T>
        </Button>
        {!item.fromFallback ? (
          <>
            <Button
              variant="outline"
              disabled={busy || !canOperate}
              onClick={() => setContractDialogOpen(true)}
            >
              {item.contract === null ? <T>Define completion</T> : <T>Edit contract</T>}
            </Button>
            {item.destination === "can_resume" ? (
              <>
                <Button
                  variant="outline"
                  disabled={busy || !canOperate}
                  onClick={() => void handleAdmit(true)}
                >
                  <T>Test in shadow</T>
                </Button>
                {effectiveMode === "pilot" ? (
                  <Button
                    disabled={busy || !canOperate || !item.canAutoAdmitInPilot}
                    onClick={() => void handleAdmit(false)}
                  >
                    <PlayIcon />
                    <T>Resume once</T>
                  </Button>
                ) : null}
              </>
            ) : null}
            {item.contract?.status === "paused" ? (
              <Button
                variant="outline"
                disabled={busy || !canOperate}
                onClick={() => void handleContractStatus("active")}
              >
                <PlayIcon />
                <T>Resume contract</T>
              </Button>
            ) : null}
            {item.contract?.status === "active" ? (
              <>
                <Button
                  variant="outline"
                  disabled={busy || !canOperate}
                  onClick={() => void handleContractStatus("paused")}
                >
                  <PauseIcon />
                  <T>Pause contract</T>
                </Button>
                <Button
                  variant="destructive-outline"
                  disabled={busy || !canOperate}
                  onClick={() => void handleContractStatus("revoked")}
                >
                  <XIcon />
                  <T>Revoke</T>
                </Button>
              </>
            ) : null}
          </>
        ) : null}
      </div>

      {item.contract !== null ? (
        <section className="space-y-2 rounded-lg border border-border p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              <T>
                Completion contract · rev <Var>{item.contract.revision}</Var>
              </T>
            </h3>
            <Badge variant={item.contract.status === "active" ? "success" : "outline"} size="sm">
              {m(continuityContractStatusLabel(item.contract.status))}
            </Badge>
          </div>
          <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-xs text-muted-foreground">
                <T>Objective</T>
              </dt>
              <dd className="text-foreground">{item.contract.objective}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">
                <T>Exit criteria</T>
              </dt>
              <dd className="text-foreground">{item.contract.exitCriteria}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">
                <T>Action scope</T>
              </dt>
              <dd className="text-foreground">
                {item.contract.allowedAction === "edit_and_verify" ? (
                  <T>Edit and verify (isolated worktree)</T>
                ) : (
                  <T>Verify only</T>
                )}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">
                <T>Extra time cap</T>
              </dt>
              <dd className="font-mono text-foreground">
                <T>
                  <Var>{item.contract.maxExtraMinutes}</Var> min
                </T>
              </dd>
            </div>
          </dl>
          {item.contract.allowedPaths.length > 0 ? (
            <div className="text-xs text-muted-foreground">
              <span className="font-medium text-foreground">
                <T>Allowed paths: </T>
              </span>
              <span className="font-mono">{item.contract.allowedPaths.join(", ")}</span>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="rounded-lg border border-border">
        <button
          type="button"
          className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-sm font-medium text-foreground"
          onClick={() => setGitExpanded((open) => !open)}
        >
          <span className="flex items-center gap-2">
            <GitBranchIcon className="size-4 text-muted-foreground" />
            <T>Git status (on demand)</T>
          </span>
          <ChevronDownIcon className="size-4 text-muted-foreground" />
        </button>
        {gitExpanded ? (
          <div className="border-t border-border p-4">
            {(item.workspace?.effectiveCwd ?? item.worktreePath)?.trim() ? (
              <OnDemandGitStatus
                environmentId={item.environmentId}
                cwd={(item.workspace?.effectiveCwd ?? item.worktreePath)!.trim()}
              />
            ) : (
              <p className="text-xs text-muted-foreground">
                <T>No checkout directory recorded for this thread.</T>
              </p>
            )}
          </div>
        ) : null}
      </section>

      {!item.fromFallback ? (
        <section className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
          <div className="text-xs text-muted-foreground">
            <T>Audit feedback never changes permissions or limits.</T>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !canOperate}
              onClick={() => void handleFeedback("should_have_continued")}
            >
              <ThumbsUpIcon />
              <T>Should have continued</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !canOperate}
              onClick={() => void handleFeedback("should_have_stopped")}
            >
              <ThumbsDownIcon />
              <T>Should have stopped</T>
            </Button>
          </div>
        </section>
      ) : null}

      {contractDialogOpen ? (
        <ContinuityContractDialog
          open={contractDialogOpen}
          onOpenChange={setContractDialogOpen}
          environmentId={item.environmentId}
          threadId={item.threadId}
          threadTitle={item.title}
          initialContract={item.contract}
          onSaved={() => {
            if (onContractSaved !== undefined) onContractSaved(item.threadId);
            else onRefresh();
          }}
        />
      ) : null}
    </div>
  );
}
