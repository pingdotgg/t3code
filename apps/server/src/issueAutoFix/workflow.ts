import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { IssueDetail } from "@t3tools/contracts/issue";
import {
  IssueAutoFixError,
  type IssueAutoFixRule,
  type IssueAutoFixRun,
} from "@t3tools/contracts/issueAutoFix";
import type { PullRequestDetail, PullRequestRef } from "@t3tools/contracts/pullRequest";
import { buildAutoFixPrompt } from "@t3tools/shared/issueAutoFix";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";
import { providerUnavailableReason } from "@t3tools/shared/providerFallback";
import { rollupCheckStatuses } from "@t3tools/source-control-core/server/pullRequestChecks";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Issues from "../issue/IssueService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Fallback from "../orchestration-v2/ProviderFallbackService.ts";
import * as ThreadIssues from "../orchestration-v2/ThreadIssueService.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as PullRequests from "../pullRequest/PullRequestService.ts";
import * as Watches from "../pullRequest/PullRequestWatchService.ts";
import { resolveBranchTarget } from "../pullRequest/pullRequestTarget.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";

function checksState(pr: PullRequestDetail) {
  const rollup = rollupCheckStatuses(pr.checks.map((check) => check.status));
  if (rollup === "failing") return rollup;
  if (pr.checks.some((check) => check.placeholder) || (pr.workflowApprovalsRequired ?? 0) > 0)
    return "pending";
  if (pr.checks.length === 0 && pr.viewerPermissions.cleanMergeState === true) return "passing";
  return rollup;
}

export const makeWorkflow = Effect.gen(function* () {
  const fallback = yield* Fallback.ProviderFallbackService;
  const providers = yield* Providers.ProviderRegistry;
  const threads = yield* Threads.ThreadManagementService;
  const launcher = yield* Launch.ThreadLaunchService;
  const links = yield* ThreadIssues.ThreadIssueService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const prs = yield* PullRequests.PullRequestService;
  const watches = yield* Watches.PullRequestWatchService;
  const issues = yield* Issues.IssueService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const taskFolders = yield* TaskFolders.TaskFolders;

  const chooseModel = Effect.fn("IssueAutoFixService.chooseModel")(function* ({
    projectId,
    modelPolicy,
  }: IssueAutoFixRule) {
    const { deviceId, useProviderFallbackTiers, fallbackModelSelection } = modelPolicy;
    if (useProviderFallbackTiers) {
      const { policy, evaluation } = yield* fallback.getStatus({ projectId, deviceId });
      if (policy.enabled && policy.order.length) {
        const first = evaluation.candidates.find((candidate) => candidate.available);
        if (policy.autoRedeem && first && !first.eligible && first.quota?.resetCreditInput) {
          const result = yield* fallback.resolveAutoTakeover({
            projectId,
            deviceId,
            currentSelection: first.selection,
            confirmedLimit: first.quota.exhausted,
            forceSwitch: true,
            allowAutoRedeem: true,
          });
          if (result.action !== "none") return result.selection;
        }
        if (evaluation.selected) return evaluation.selected;
        return yield* new IssueAutoFixError({
          message: "No fallback tier currently has sufficient quota.",
        });
      }
    }
    const available = yield* providers.getProviders;
    for (const provider of available.toSorted(
      (a, b) =>
        Number(b.instanceId === fallbackModelSelection?.instanceId) -
        Number(a.instanceId === fallbackModelSelection?.instanceId),
    )) {
      if (
        providerUnavailableReason(provider) !== null ||
        !(yield* threads.isProviderInstanceEnabledForProject({
          projectId,
          instanceId: provider.instanceId,
        }))
      )
        continue;
      if (fallbackModelSelection?.instanceId === provider.instanceId) return fallbackModelSelection;
      const model = provider.models.find((item) => item.isDefault) ?? provider.models[0];
      if (model) return { instanceId: provider.instanceId, model: model.slug };
    }
    return yield* new IssueAutoFixError({
      message: "No enabled provider model is available for this project.",
    });
  });

  const availableBranch = Effect.fn("IssueAutoFixService.availableBranch")(function* (
    run: IssueAutoFixRun,
    rule: IssueAutoFixRule,
  ) {
    return yield* launcher
      .checkWorktreeBase({
        projectId: run.projectId,
        workspaceStrategy: {
          type: "worktree",
          baseRef: rule.workflow.baseBranch,
          branch: run.branch,
        },
      })
      .pipe(
        Effect.as(run.branch),
        Effect.catchTags({
          ThreadLaunchBranchExistsError: () =>
            Effect.succeed(run.branch + "-" + run.id.slice(0, 8)),
        }),
      );
  });

  const launch = Effect.fn("IssueAutoFixService.launch")(function* (
    run: IssueAutoFixRun,
    rule: IssueAutoFixRule,
    issue: IssueDetail,
  ) {
    if (!run.threadId || !run.modelSelection)
      return yield* new IssueAutoFixError({ message: "Missing thread or model selection." });
    const { modelPolicy, workflow } = rule;
    const launched = yield* launcher.launch({
      commandId: CommandId.make("issue-autofix:" + run.id),
      threadId: run.threadId,
      projectId: run.projectId,
      title: issue.displayKey + " " + issue.title,
      titleRenamed: true,
      modelSelection: run.modelSelection,
      runtimeMode: modelPolicy.runtimeMode,
      interactionMode: modelPolicy.interactionMode,
      workspaceStrategy: { type: "worktree", baseRef: workflow.baseBranch, branch: run.branch },
      initialMessage: {
        text: buildAutoFixPrompt(issue, workflow),
        attachments: [],
        ...(modelPolicy.useProviderFallbackTiers
          ? {
              useProviderFallback: true as const,
              ...(modelPolicy.deviceId ? { fallbackDeviceId: modelPolicy.deviceId } : {}),
            }
          : {}),
      },
      createdBy: "agent",
      creationSource: "server",
    });
    return yield* linkIssue({ ...run, threadId: launched.threadId }, issue);
  });

  const linkIssue = Effect.fn("IssueAutoFixService.linkIssue")(function* (
    run: IssueAutoFixRun,
    issue: IssueDetail,
  ) {
    if (!run.threadId) return yield* new IssueAutoFixError({ message: "Missing thread." });
    const result = yield* links
      .link({
        threadId: run.threadId,
        ref: { projectId: run.projectId, ...run.issue },
        url: issue.url,
        displayKey: issue.displayKey,
        title: issue.title,
        source: "agent",
      })
      .pipe(Effect.result);
    if (result._tag === "Failure")
      return { ...run, status: "linking" as const, error: "Could not link the issue. Retrying." };
    return { ...run, status: "running" as const, error: null };
  });

  const stop = Effect.fn("IssueAutoFixService.stop")(function* (run: IssueAutoFixRun) {
    if (!run.threadId) return;
    const thread = yield* orchestrator.getThreadShell(run.threadId);
    if (!thread || thread.deletedAt) return;
    if (run.status === "ci_watching" && run.pullRequest)
      yield* watches.setWatching({
        threadId: run.threadId,
        target: run.pullRequest,
        watching: false,
      });
    if (thread.activeRunId)
      yield* threads.dispatch({
        type: "run.interrupt",
        threadId: run.threadId,
        commandId: CommandId.make("issue-autofix-stop:" + run.id),
        runId: thread.activeRunId,
      });
  });

  const observe = Effect.fn("IssueAutoFixService.observe")(function* (
    run: IssueAutoFixRun,
    rule: IssueAutoFixRule,
  ) {
    if (!run.threadId) return yield* new IssueAutoFixError({ message: "Missing thread." });
    const threadId = run.threadId;
    const { workflow, projectId } = rule;
    const thread = yield* orchestrator.getThreadShell(threadId);
    if (!thread || thread.archivedAt || thread.deletedAt)
      return { ...run, status: "cancelled" as const };
    if (run.status === "linking") {
      const issue = yield* issues.detail({ ...run.issue, projectId, brief: true });
      return yield* linkIssue(run, issue);
    }
    const terminal =
      thread.activeRunId === null &&
      ["completed", "cancelled", "interrupted", "failed", "rolled_back"].includes(thread.status);
    const failed = thread.status !== "completed";
    const finished = {
      ...run,
      status: failed ? ("failed" as const) : ("completed" as const),
      error: failed ? "Fix thread stopped without completing." : null,
    };
    if (!workflow.openPr) return terminal ? finished : run;
    let ref: PullRequestRef | null = run.pullRequest;
    if (!ref) {
      const project = yield* prs.addressedProject(projectId);
      const linked = threadPullRequestsOf(thread).find(
        (link) => link.source !== "stack-dismissed" && link.snapshot?.headBranch === run.branch,
      );
      const target =
        linked ??
        (yield* resolveBranchTarget(thread, project, prs.summary).pipe(
          Effect.catchTags({ PullRequestBranchHasNoneError: () => Effect.succeed(null) }),
        ));
      if (target)
        ref = {
          projectId,
          host: target.host,
          repository: target.repository,
          number: target.number,
        };
      else {
        const listed = yield* prs.list({ projectId, state: "all", limit: 100 });
        const pr = listed.entries.find(
          (entry) => entry.headBranch === run.branch && entry.baseBranch === workflow.baseBranch,
        );
        if (pr) ref = { projectId, repository: pr.repository, host: pr.host, number: pr.number };
        else if (
          terminal &&
          !listed.errors.length &&
          (yield* Clock.currentTimeMillis) -
            (thread.latestRunCompletedAt
              ? DateTime.toEpochMillis(thread.latestRunCompletedAt)
              : Date.parse(run.updatedAt)) >
            120000
        )
          return {
            ...finished,
            status: "failed" as const,
            error: "Fix thread ended without a pull request.",
          };
      }
      if (!ref) return run;
      if (project?.repositoryIdentity) {
        const repository = sourceControlDefinitions.repositorySelector(project.repositoryIdentity);
        const host = sourceControlDefinitions.changeRequestHost(
          project.repositoryIdentity,
          project.repositoryIdentity.provider,
        );
        if (
          (host && ref.host && host.toLowerCase() !== ref.host.toLowerCase()) ||
          (repository && repository.toLowerCase() !== ref.repository.toLowerCase())
        )
          return {
            ...run,
            status: "failed" as const,
            error: "Pull request belongs to another repository.",
          };
      }
    }
    const pr = yield* prs.detail(ref);
    if (
      pr.headBranch !== run.branch ||
      pr.baseBranch !== workflow.baseBranch ||
      (pr.headRepositoryNameWithOwner &&
        pr.headRepositoryNameWithOwner.toLowerCase() !== pr.repository.toLowerCase()) ||
      Date.parse(pr.createdAt) < Date.parse(run.createdAt) - 1000
    )
      return {
        ...run,
        status: "failed" as const,
        error: "Pull request does not match the automation branch.",
      };
    const next: IssueAutoFixRun = {
      ...run,
      pullRequest: ref,
      checksState: checksState(pr),
      error: null,
      status: run.status === "ci_watching" ? "ci_watching" : "pr_open",
    };
    if (pr.state === "closed") return { ...next, status: "closed" as const };
    if (pr.state === "merged") {
      if (workflow.closeIssueOnMerge) {
        const issueRef = { projectId, ...run.issue };
        const issue = yield* issues.detail({ ...issueRef, refresh: true });
        if (issue.state.category !== "closed") {
          const state =
            issue.states.find(
              (item) => item.category === "closed" && item.closeReason === "completed",
            ) ?? issue.states.find((item) => item.category === "closed");
          if (!state)
            return yield* new IssueAutoFixError({ message: "The tracker has no closed state." });
          yield* issues.setState({ ...issueRef, state: state.name });
        }
      }
      const warnings: string[] = [];
      if (workflow.deleteBranchOnMerge && pr.viewerPermissions.actions.includes("delete-branch")) {
        const deleted = yield* prs
          .runAction({ ...ref, action: "delete-branch" })
          .pipe(Effect.result);
        if (deleted._tag === "Failure") {
          warnings.push("the source branch could not be deleted");
        }
      }
      if (workflow.deleteWorktreeOnMerge && thread.worktreePath) {
        const projectShell = yield* projects
          .getShell(projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const workspaceRoot = Option.isSome(projectShell) ? projectShell.value.workspaceRoot : null;
        if (
          workspaceRoot &&
          thread.worktreePath !== workspaceRoot &&
          !isSameOrInsideProjectPath(thread.worktreePath, workspaceRoot)
        ) {
          if (thread.activeRunId !== null) {
            warnings.push("the worktree is still in use by an active turn");
          } else {
            const removed = yield* taskFolders
              .removeWorktree({
                cwd: workspaceRoot,
                path: thread.worktreePath,
                force: false,
                projectCommands: "request-not-permitted",
              })
              .pipe(Effect.result);
            if (removed._tag === "Failure") {
              warnings.push("the worktree could not be removed");
            }
          }
        }
      }
      return {
        ...next,
        status: "merged" as const,
        error: warnings.length > 0 ? `Merged, but ${warnings.join(" and ")}.` : null,
      };
    }
    if (workflow.enablePrAutoFixCi && run.status !== "ci_watching") {
      yield* watches.setWatching({
        threadId,
        target: { url: pr.url },
        watching: true,
        autoFix: true,
      });
      return { ...next, status: "ci_watching" as const };
    }
    if (
      workflow.autoMergeOnCiPass &&
      pr.state === "open" &&
      !pr.isDraft &&
      pr.mergeability === "mergeable" &&
      pr.headSha &&
      next.checksState === "passing" &&
      !pr.mergeQueue &&
      pr.reviewDecision !== "changes-requested" &&
      pr.reviewDecision !== "review-required" &&
      !pr.rebaseRequired &&
      !pr.unresolvedThreadsBlockMerge &&
      pr.viewerPermissions.actions.includes("merge") &&
      pr.mergeCapabilities[workflow.mergeMethod]
    ) {
      const fresh = yield* prs.summary(
        { ...ref, allowStale: false },
        { bypassCache: true, recoverTransientFailure: false },
      );
      if (
        fresh.headSha === pr.headSha &&
        fresh.state === "open" &&
        fresh.isDraft !== true &&
        fresh.baseBranch === pr.baseBranch &&
        fresh.headBranch === run.branch &&
        (fresh.mergeability === undefined || fresh.mergeability === "mergeable") &&
        !fresh.mergeQueue &&
        fresh.reviewDecision !== "changes-requested" &&
        fresh.reviewDecision !== "review-required" &&
        (fresh.checksState == null || fresh.checksState === "passing")
      )
        yield* prs.runAction({
          ...ref,
          action: "merge",
          mergeMethod: workflow.mergeMethod,
          expectedHeadSha: pr.headSha,
        });
    }
    return next;
  });
  return { launch, chooseModel, stop, observe, availableBranch };
});
