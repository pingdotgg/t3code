import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { useState } from "react";
import { useQuietThreadShellSelector } from "~/state/entities";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { IssueAutoFixRule, IssueAutoFixRun } from "@t3tools/contracts/issueAutoFix";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { GitBranchIcon, MessageSquareIcon, TriangleAlertIcon } from "lucide-react";
import { useNowAfter } from "~/hooks/useDeadline";
import { buildThreadRouteParams } from "~/threadRoutes";
import { textDirection } from "~/textDirection";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SettingsGroup } from "./SettingsGroup";
import { displayIssueKey, runStatusLabel } from "./issueAutoFixSettings.logic";
import { resolveEffectiveFallbackPolicy } from "./providerFallbackSettings.logic";

export function FixThreadLink({
  environmentId,
  threadId,
  duplicate = false,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  duplicate?: boolean;
}) {
  const gt = useGT();
  return (
    <Link
      className="inline-flex items-center gap-1 text-foreground hover:underline"
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams({ environmentId, threadId })}
    >
      <MessageSquareIcon className="size-3" />
      {duplicate ? gt`Existing thread` : gt`Fix thread`}
    </Link>
  );
}

const selectWorktree = (shell: EnvironmentThreadShell | null) => shell?.worktreePath ?? null;

function WorktreeCheck({
  environmentId,
  run,
  threadId,
}: {
  environmentId: EnvironmentId;
  run: IssueAutoFixRun;
  threadId: ThreadId;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const path = useQuietThreadShellSelector(scopeThreadRef(environmentId, threadId), selectWorktree);
  const canRead = useAtomValue(vcsEnvironment.listWorktrees.permissionAtom(environmentId));
  const list = useAtomCommand(vcsEnvironment.listWorktrees);
  const [checking, setChecking] = useState(false);
  const [deleted, setDeleted] = useState(false);
  if (!path || !canRead) return null;
  if (deleted) return <Badge variant="success">{gt`Worktree deleted`}</Badge>;
  const check = async () => {
    setChecking(true);
    const result = await list({ environmentId, input: { projectId: run.projectId } });
    setChecking(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not check worktree`,
        description: atomCommandFailureMessage(result, resolve),
      });
      return;
    }
    const present = result.value.worktrees.some(
      (entry) =>
        entry.branch === run.branch ||
        normalizeProjectPathForComparison(entry.path) === normalizeProjectPathForComparison(path),
    );
    if (present) toastManager.add({ type: "info", title: gt`The worktree is still present.` });
    else if (result.value.worktrees.some((entry) => entry.main)) setDeleted(true);
    else toastManager.add({ type: "error", title: gt`Could not verify worktree cleanup.` });
  };
  return (
    <Button variant="ghost-muted" size="xs" disabled={checking} onClick={() => void check()}>
      {checking ? gt`Checking…` : gt`Check worktree`}
    </Button>
  );
}

function RunStatus({ run }: { run: IssueAutoFixRun }) {
  const resolve = useMessages();
  const now = useNowAfter(run.status === "queued" ? Date.parse(run.dueAt) : null);
  const variant =
    run.status === "failed"
      ? "error"
      : run.status === "merged" || run.status === "completed"
        ? "success"
        : run.status === "duplicate"
          ? "warning"
          : run.status === "cancelled" || run.status === "closed"
            ? "secondary"
            : "info";
  return <Badge variant={variant}>{resolve(runStatusLabel(run, now))}</Badge>;
}

export function IssueAutoFixRunsList({
  environmentId,
  runs,
  rules,
  settings,
  onAction,
  busy,
}: {
  environmentId: EnvironmentId;
  runs: readonly IssueAutoFixRun[];
  rules: readonly IssueAutoFixRule[];
  settings: ServerSettings;
  onAction: ((runId: string, action: "cancel" | "retry") => void) | undefined;
  busy: boolean;
}) {
  const gt = useGT();
  const rulesById = new Map(rules.map((rule) => [rule.id, rule]));
  return (
    <div className="space-y-2">
      <h3 className="px-4 text-sm font-semibold">{gt`Auto-Fix runs`}</h3>
      <SettingsGroup>
        {!runs.length && (
          <p className="p-4 text-sm text-muted-foreground">{gt`No runs yet. Test a rule to see which open issues match.`}</p>
        )}
        {runs.map((run) => {
          const { issue, status, pullRequest: pr, modelSelection: model, checksState } = run;
          const rule = run.ruleId ? rulesById.get(run.ruleId) : undefined;
          const { policy } = resolveEffectiveFallbackPolicy(
            settings,
            rule?.modelPolicy.deviceId ?? null,
          );
          const tier =
            model && policy.enabled && (rule?.modelPolicy.useProviderFallbackTiers ?? !run.ruleId)
              ? policy.order.findIndex(
                  (item) => item.instanceId === model.instanceId && item.model === model.model,
                ) + 1
              : 0;
          const active = [
            "queued",
            "launching",
            "linking",
            "running",
            "pr_open",
            "ci_watching",
          ].includes(status);
          const retry =
            ["failed", "cancelled", "duplicate", "closed"].includes(status) &&
            (!run.ruleId || rule);
          return (
            <div key={run.id} className="space-y-2 px-4 py-3">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <RunStatus run={run} />
                <Link
                  to="/issues"
                  search={{
                    who: "all",
                    status: "all",
                    selectedEnvironmentId: environmentId,
                    selectedProjectId: run.projectId,
                    selectedHost: issue.host,
                    tracker: issue.tracker,
                    scope: issue.scope,
                    key: issue.key,
                  }}
                  className="min-w-40 flex-1 truncate text-sm font-medium hover:underline"
                >
                  <bdi className="me-1.5 text-muted-foreground">{displayIssueKey(issue.key)}</bdi>
                  <bdi dir={textDirection(run.title)}>{run.title}</bdi>
                </Link>
                {status === "merged" && run.threadId && (
                  <WorktreeCheck environmentId={environmentId} run={run} threadId={run.threadId} />
                )}
                {onAction && (active || retry) && (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    disabled={busy}
                    onClick={() => onAction(run.id, active ? "cancel" : "retry")}
                  >
                    {active ? gt`Cancel` : gt`Retry`}
                  </Button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
                {run.threadId && (
                  <FixThreadLink environmentId={environmentId} threadId={run.threadId} />
                )}
                {run.duplicateOfThreadId && (
                  <FixThreadLink
                    environmentId={environmentId}
                    threadId={run.duplicateOfThreadId}
                    duplicate
                  />
                )}
                {pr && (
                  <Link
                    to="/pull-requests"
                    search={{
                      state: "all",
                      involvement: "all",
                      repository: pr.repository,
                      number: pr.number,
                      selectedEnvironmentId: environmentId,
                      selectedProjectId: pr.projectId,
                      selectedHost: pr.host,
                    }}
                    className="inline-flex items-center gap-1 text-foreground hover:underline"
                  >
                    <PullRequestGlyph.pullRequest className="size-3" />
                    {gt`PR #${{ number: pr.number }}`}
                  </Link>
                )}
                {checksState && (
                  <Badge
                    variant={
                      checksState === "passing"
                        ? "success"
                        : checksState === "failing"
                          ? "error"
                          : "secondary"
                    }
                  >
                    {checksState === "passing"
                      ? gt`CI passed`
                      : checksState === "failing"
                        ? gt`CI failed`
                        : gt`CI pending`}
                  </Badge>
                )}
                {tier > 0 && (
                  <Tooltip>
                    <TooltipTrigger
                      render={<Badge variant="info" />}
                    >{gt`Tier ${{ tier }}`}</TooltipTrigger>
                    <TooltipPopup>{gt`Position in the current provider fallback order`}</TooltipPopup>
                  </Tooltip>
                )}
                {model && (
                  <Badge variant="secondary" className="max-w-full">
                    <span className="truncate">
                      {model.instanceId} · {model.model}
                    </span>
                  </Badge>
                )}
                {run.branch && (
                  <span className="inline-flex min-w-0 items-center gap-1">
                    <GitBranchIcon className="size-3 shrink-0" />
                    <code className="truncate">{run.branch}</code>
                  </span>
                )}
              </div>
              {run.error && (
                <p
                  role="status"
                  className="flex items-start gap-1.5 text-xs text-warning-foreground wrap-anywhere"
                >
                  <TriangleAlertIcon className="size-3.5 shrink-0" />
                  {run.error}
                </p>
              )}
            </div>
          );
        })}
      </SettingsGroup>
    </div>
  );
}
