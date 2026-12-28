import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import type { IssueDetail } from "@t3tools/contracts/issue";
import {
  IssueAutoFixError,
  type IssueAutoFixRule,
  type IssueAutoFixRun,
} from "@t3tools/contracts/issueAutoFix";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { PullRequestDetail, PullRequestRef } from "@t3tools/contracts/pullRequest";
import { buildAutoFixPrompt } from "@t3tools/shared/issueAutoFix";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";
import { providerUnavailableReason, sameModelTarget } from "@t3tools/shared/providerFallback";
import { rollupCheckStatuses } from "@t3tools/source-control-core/server/pullRequestChecks";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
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
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";

function checksState(pr: PullRequestDetail) {
  const rollup = rollupCheckStatuses(pr.checks.map((check) => check.status));
  if (rollup === "failing") return rollup;
  if (pr.checks.some((check) => check.placeholder) || (pr.workflowApprovalsRequired ?? 0) > 0)
    return "pending";
  if (pr.checks.length === 0 && pr.viewerPermissions.cleanMergeState === true) return "passing";
  return rollup;
}

function matchesSource(pr: PullRequestDetail, run: IssueAutoFixRun, rule: IssueAutoFixRule) {
  return (
    pr.projectId === run.projectId &&
    pr.headBranch === run.branch &&
    pr.baseBranch === rule.workflow.baseBranch &&
    !!pr.headRepositoryNameWithOwner?.trim() &&
    pr.headRepositoryNameWithOwner.toLowerCase() === pr.repository.toLowerCase() &&
    Date.parse(pr.createdAt) >= Date.parse(run.createdAt) - 1000
  );
}

function mergeReady(pr: PullRequestDetail, method: IssueAutoFixRule["workflow"]["mergeMethod"]) {
  return (
    pr.state === "open" &&
    !pr.isDraft &&
    pr.mergeability === "mergeable" &&
    checksState(pr) === "passing" &&
    !pr.mergeQueue &&
    pr.reviewDecision !== "changes-requested" &&
    pr.reviewDecision !== "review-required" &&
    !pr.rebaseRequired &&
    !pr.unresolvedThreadsBlockMerge &&
    pr.viewerPermissions.actions.includes("merge") &&
    pr.mergeCapabilities[method]
  );
}

// Only these adapters send the reviewed SHA with the merge write. GitLab rebases replace it.
function pinsMergeHead(pr: PullRequestDetail, method: IssueAutoFixRule["workflow"]["mergeMethod"]) {
  return (
    ["github", "forgejo", "gitcafe", "tanstack-source"].includes(pr.provider) ||
    (pr.provider === "gitlab" && method !== "rebase")
  );
}

export const makeWorkflow = Effect.gen(function* () {
  const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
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
  const git = yield* GitVcsDriver.GitVcsDriver;
  const taskFolders = yield* TaskFolders.TaskFolders;

  const chooseModel = Effect.fn("IssueAutoFixService.chooseModel")(function* ({
    projectId,
    modelPolicy,
  }: IssueAutoFixRule) {
    const { deviceId, useProviderFallbackTiers, fallbackModelSelection } = modelPolicy;
    if (useProviderFallbackTiers) {
      const { policy, evaluation } = yield* fallback.getStatus({ projectId, deviceId });
      if (policy.enabled && policy.order.length) {
        if (
          fallbackModelSelection &&
          evaluation.candidates.some(
            (candidate) =>
              candidate.eligible && sameModelTarget(candidate.selection, fallbackModelSelection),
          )
        )
          return fallbackModelSelection;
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
        fallbackModelSelection &&
        !useProviderFallbackTiers &&
        provider.instanceId !== fallbackModelSelection.instanceId
      )
        continue;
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

  const claimRefForIssue = (issue: IssueAutoFixRun["issue"]) => {
    const rawKey = issue.key.trim();
    const suffix = /^[a-z0-9._-]+$/i.test(rawKey)
      ? rawKey.toLowerCase()
      : "hex-" +
        Array.from(new TextEncoder().encode(rawKey), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
    return `refs/heads/autofix/claims/${suffix}`;
  };

  const claimIssue = Effect.fn("IssueAutoFixService.claimIssue")(
    function* (run: IssueAutoFixRun, rule: IssueAutoFixRule) {
      const project = yield* projects.getShell(run.projectId);
      if (Option.isNone(project)) return null;
      const cwd = project.value.workspaceRoot;
      const { commitSha: baseSha } = yield* git.resolveCommit({
        cwd,
        revision: rule.workflow.baseBranch,
      });
      const treeResult = yield* git.execute({
        cwd,
        operation: "IssueAutoFixService.claimIssueTree",
        args: ["rev-parse", "--verify", baseSha + "^{tree}"],
        timeoutMs: 10000,
        maxOutputBytes: 4096,
      });
      const treeSha = treeResult.stdout.trim();
      if (!treeSha) return null;
      // Create a unique per-acquisition commit object so another host recreating the claim from
      // the same base branch gets a different SHA and cannot be deleted by our lease.
      const claimNonce = `${run.id}:${yield* Clock.currentTimeMillis}:${yield* Random.nextIntBetween(0, 0x7fffffff)}`;
      const commitResult = yield* git.execute({
        cwd,
        operation: "IssueAutoFixService.claimIssueCommit",
        args: [
          "-c",
          "user.name=AK Code Auto-Fix",
          "-c",
          "user.email=autofix@akcode.local",
          "commit-tree",
          treeSha,
          "-p",
          baseSha,
          "-m",
          `akcode-autofix-claim:${claimNonce}`,
        ],
        timeoutMs: 10000,
        maxOutputBytes: 4096,
      });
      const commitSha = commitResult.stdout.trim();
      if (!commitSha) return null;
      const ref = claimRefForIssue(run.issue);
      // The empty lease forbids even a fast-forward. Git also exits zero for an
      // identical ref, so only the porcelain '*' (new ref) grants ownership.
      const refspec = commitSha + ":" + ref;
      const result = yield* git
        .execute({
          cwd,
          operation: "IssueAutoFixService.claimIssue",
          args: [
            "push",
            "--porcelain",
            "--no-follow-tags",
            "--force-with-lease=" + ref + ":",
            "origin",
            refspec,
          ],
          allowNonZeroExit: true,
          timeoutMs: 15000,
          maxOutputBytes: 4096,
        })
        .pipe(Effect.orElseSucceed(() => null));
      // A timeout or partial report can hide a successful push to an earlier destination.
      if (!result || result.stdoutTruncated)
        return { ref, commitSha, complete: false, occupied: false, needsCleanup: true };
      const created = result.stdout
        .split("\n")
        .some((line) => line.startsWith("*\t" + refspec + "\t"));
      const occupied = result.stdout
        .split("\n")
        .some(
          (line) =>
            line.startsWith("=\t" + refspec + "\t") ||
            (line.startsWith("!\t" + refspec + "\t") &&
              (line.includes("(stale info)") ||
                result.stderr.includes("reference already exists"))),
        );
      return {
        ref,
        commitSha,
        complete: created && result.exitCode === 0 && !occupied,
        occupied,
        needsCleanup: created,
      };
    },
    Effect.orElseSucceed(() => null),
  );

  const releaseClaim = Effect.fn("IssueAutoFixService.releaseClaim")(function* (
    run: IssueAutoFixRun,
    claim: { readonly ref: string; readonly commitSha: string },
  ): Effect.fn.Return<"released" | "not_owned" | "transient_error"> {
    const project = yield* projects
      .getShell(run.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project)) return "transient_error";
    const cwd = project.value.workspaceRoot;
    const pushed = yield* git
      .execute({
        cwd,
        operation: "IssueAutoFixService.releaseClaim",
        args: [
          "push",
          "--porcelain",
          "--no-follow-tags",
          "--force-with-lease=" + claim.ref + ":" + claim.commitSha,
          "origin",
          ":" + claim.ref,
        ],
        env: { LC_ALL: "C" },
        allowNonZeroExit: true,
        timeoutMs: 15000,
        maxOutputBytes: 4096,
      })
      .pipe(Effect.result);
    if (pushed._tag === "Failure") return "transient_error";
    if (pushed.success.exitCode === 0) return "released";
    if (pushed.success.stdoutTruncated) return "transient_error";
    // Git reports one leased delete per push URL. Checking a resolved URL with ls-remote
    // can apply insteadOf a second time and inspect a different repository.
    const settled = pushed.success.stdout
      .split(/\r?\n/u)
      .filter(
        (line) =>
          line.startsWith("-\t:" + claim.ref + "\t") ||
          line === "!\t(delete):" + claim.ref + "\t[rejected] (stale info)",
      );
    if (!settled.length) return "transient_error";
    const targets = yield* git
      .execute({
        cwd,
        operation: "IssueAutoFixService.resolveClaimPushUrl",
        args: ["remote", "get-url", "--push", "--all", "origin"],
        timeoutMs: 10000,
        maxOutputBytes: 4096,
      })
      .pipe(Effect.result);
    if (targets._tag === "Failure" || targets.success.stdoutTruncated) return "transient_error";
    const count = targets.success.stdout.split(/\r?\n/u).filter(Boolean).length;
    return settled.length === count ? "not_owned" : "transient_error";
  });

  const launch = Effect.fn("IssueAutoFixService.launch")(function* (
    run: IssueAutoFixRun,
    rule: IssueAutoFixRule,
    issue: IssueDetail,
  ) {
    if (!run.threadId || !run.modelSelection)
      return yield* new IssueAutoFixError({ message: "Missing thread or model selection." });
    const { modelPolicy, workflow } = rule;
    const allProviders = yield* providers.getProviders;
    const selectedProvider = allProviders.find(
      (provider) => provider.instanceId === run.modelSelection!.instanceId,
    );
    const selectedModel = selectedProvider?.models.find(
      (model) => model.slug === run.modelSelection!.model,
    );
    const persistentDescriptor = workflow.goalMode
      ? selectedModel?.capabilities?.optionDescriptors?.find(
          (descriptor) =>
            descriptor.type === "select" &&
            (descriptor.id === "reasoningEffort" || descriptor.role === "reasoning") &&
            descriptor.options.some((choice) => choice.id === "persistent"),
        )
      : undefined;
    const modelSelection =
      persistentDescriptor === undefined
        ? run.modelSelection
        : {
            ...run.modelSelection,
            options: [
              ...(run.modelSelection.options ?? []).filter(
                (entry) => entry.id !== persistentDescriptor.id,
              ),
              { id: persistentDescriptor.id, value: "persistent" },
            ],
          };
    let runtimeMode = modelPolicy.runtimeMode;
    if (workflow.yoloMode) {
      const supported = selectedProvider?.supportedRuntimeModes;
      const modes: readonly RuntimeMode[] = [
        "full-access",
        "auto",
        "auto-accept-edits",
        "approval-required",
      ];
      const allowed = modes.find(
        (mode) =>
          !isRuntimeModeAbove(mode, managedPolicy?.limits?.maxRuntimeMode) &&
          (!supported?.length || supported.includes(mode)),
      );
      if (!allowed)
        return yield* new IssueAutoFixError({
          message: "No permitted runtime mode is supported by the selected provider.",
        });
      runtimeMode = allowed;
    }
    const text = buildAutoFixPrompt(issue, workflow, {
      nativePersistent: persistentDescriptor !== undefined,
    });
    if (text === null)
      return yield* new IssueAutoFixError({
        message:
          "The goal exceeds 4,000 characters. Shorten the extra instructions or disable goal mode.",
      });
    const launched = yield* launcher.launch({
      commandId: CommandId.make("issue-autofix:" + run.id),
      threadId: run.threadId,
      projectId: run.projectId,
      title: issue.displayKey + " " + issue.title,
      titleRenamed: true,
      modelSelection,
      runtimeMode,
      interactionMode: workflow.yoloMode ? "default" : modelPolicy.interactionMode,
      workspaceStrategy: { type: "worktree", baseRef: workflow.baseBranch, branch: run.branch },
      initialMessage: {
        text,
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

  const stopRepair = Effect.fn("IssueAutoFixService.stopRepair")(function* (run: IssueAutoFixRun) {
    if (run.status === "ci_watching" && run.threadId && run.pullRequest)
      yield* watches.setWatching({
        threadId: run.threadId,
        target: run.pullRequest,
        watching: false,
      });
  });

  const stop = Effect.fn("IssueAutoFixService.stop")(function* (run: IssueAutoFixRun) {
    if (!run.threadId) return;
    const thread = yield* orchestrator.getThreadShell(run.threadId);
    if (!thread || thread.deletedAt || thread.projectId !== run.projectId) return;
    yield* stopRepair(run);
    if (thread.activeRunId)
      yield* threads.dispatch({
        type: "run.interrupt",
        threadId: run.threadId,
        commandId: CommandId.make("issue-autofix-stop:" + run.id),
        runId: thread.activeRunId,
      });
  });

  const closeIssue = Effect.fn("IssueAutoFixService.closeIssue")(function* (run: IssueAutoFixRun) {
    const issueRef = { projectId: run.projectId, ...run.issue };
    const issue = yield* issues.detail({ ...issueRef, refresh: true });
    if (issue.state.category === "closed") return;
    const state =
      issue.states.find((item) => item.category === "closed" && item.closeReason === "completed") ??
      issue.states.find((item) => item.category === "closed");
    if (!state)
      return yield* new IssueAutoFixError({ message: "The tracker has no closed state." });
    yield* issues.setState({ ...issueRef, state: state.name });
  });

  const removeCheckout = Effect.fn("IssueAutoFixService.removeCheckout")(function* (
    run: IssueAutoFixRun,
    threadId: ThreadId,
    path: string,
  ) {
    const project = yield* projects.getShell(run.projectId);
    if (Option.isNone(project) || isSameOrInsideProjectPath(path, project.value.workspaceRoot))
      return yield* new IssueAutoFixError({ message: "The project folder is protected." });
    const cwd = project.value.workspaceRoot;
    const refuse = (cause?: unknown) =>
      new GitCommandError({
        operation: "IssueAutoFixService.removeCheckout",
        command: "git worktree",
        cwd,
        detail: "Could not safely release the automation worktree.",
        cause,
      });
    yield* taskFolders.removeWorktree({
      cwd,
      path,
      force: false,
      projectCommands: "request-not-permitted",
      beforeRemoveCheckout: Effect.gen(function* () {
        const [entry] = yield* git.inspectWorktrees(cwd, (candidate) => candidate === path);
        if (
          !entry?.valid ||
          entry.main ||
          entry.locked ||
          entry.prunable ||
          entry.branch !== run.branch
        )
          return yield* refuse();
        const status = yield* git.execute({
          cwd: path,
          operation: "IssueAutoFixService.status",
          args: [
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=normal",
            "--ignore-submodules=none",
          ],
          maxOutputBytes: 4096,
          stopAtOutputLimit: true,
          timeoutMs: 15000,
        });
        if (status.stdoutTruncated || status.stdout !== "") return yield* refuse();
        const ids = yield* taskFolders.worktreeThreadIds(path).pipe(Effect.mapError(refuse));
        if (ids.length !== 1 || ids[0] !== threadId) return yield* refuse();
        const current = yield* orchestrator.getThreadShell(threadId).pipe(Effect.mapError(refuse));
        if (
          !current ||
          current.activeRunId !== null ||
          current.status !== "completed" ||
          current.branch !== run.branch ||
          current.worktreePath !== path ||
          current.projectId !== run.projectId
        )
          return yield* refuse();
        yield* threads
          .dispatch({
            type: "thread.workspace.move",
            commandId: CommandId.make("issue-autofix-release:" + run.id),
            threadId,
            projectId: run.projectId,
            expectedProjectId: run.projectId,
            expectedWorktreePath: path,
            worktreePath: null,
          })
          .pipe(Effect.mapError(refuse));
      }),
    });
  });

  const pushed = Effect.fn("IssueAutoFixService.pushed")(function* (
    run: IssueAutoFixRun,
    cwd: string,
    base: string,
  ) {
    const read = (args: string[]) =>
      git
        .execute({
          cwd,
          operation: "IssueAutoFixService.verifyPush",
          args,
          timeoutMs: 15000,
          maxOutputBytes: 4096,
        })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const ref = "refs/heads/" + run.branch;
    if ((yield* read(["symbolic-ref", "HEAD"])) !== ref) return false;
    const head = yield* read(["rev-parse", "--verify", "HEAD"]);
    const { commitSha } = yield* git.resolveCommit({ cwd, revision: base });
    if (!head || !(yield* read(["rev-list", "-1", commitSha + "..HEAD"]))) return false;
    return (yield* read(["ls-remote", "--refs", "origin", ref])) === head + "\t" + ref;
  });

  const observe = Effect.fn("IssueAutoFixService.observe")(function* (
    run: IssueAutoFixRun,
    rule: IssueAutoFixRule,
    live: IssueAutoFixRule,
  ) {
    if (!run.threadId) return yield* new IssueAutoFixError({ message: "Missing thread." });
    const threadId = run.threadId;
    const { workflow, projectId } = rule;
    const thread = yield* orchestrator.getThreadShell(threadId);
    if (!thread || thread.projectId !== run.projectId || thread.archivedAt || thread.deletedAt)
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
    const settle = workflow.settleThreadOnDone || workflow.yoloMode;
    const cleanup = Effect.fnUntraced(function* (warnings: string[]) {
      if (
        (workflow.yoloMode || (workflow.openPr && workflow.deleteWorktreeOnMerge)) &&
        thread.worktreePath
      ) {
        if (thread.activeRunId !== null)
          warnings.push("the worktree is still in use by an active turn");
        else if (
          (yield* Effect.result(removeCheckout(run, threadId, thread.worktreePath)))._tag ===
          "Failure"
        )
          warnings.push("the worktree could not be removed");
      }
      if (settle && !warnings.length && terminal && !failed) {
        const closed = yield* Effect.result(
          threads.closeThread({
            action: "settle",
            threadId,
            byOwnAgent: false,
            commandId: CommandId.make("issue-autofix-settle:" + run.id),
          }),
        );
        if (closed._tag === "Failure") warnings.push("the thread could not be settled");
      }
    });
    if (!workflow.openPr) {
      if (!terminal) return run;
      if (failed || !settle) return finished;
      if (workflow.yoloMode) {
        if (
          !thread.worktreePath ||
          thread.branch !== run.branch ||
          !(yield* pushed(run, thread.worktreePath, workflow.baseBranch).pipe(
            Effect.orElseSucceed(() => false),
          ))
        )
          return {
            ...finished,
            status: "failed" as const,
            error: "Could not verify the fix commit on the remote branch.",
          };
        yield* closeIssue(run);
      }
      const warnings: string[] = [];
      yield* cleanup(warnings);
      return {
        ...finished,
        error: warnings.length ? "Completed, but " + warnings.join(" and ") + "." : null,
      };
    }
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
    if (!matchesSource(pr, run, rule))
      return {
        ...run,
        status: "failed" as const,
        error: "Pull request does not match the automation branch.",
      };
    const recordObservedSha = (
      existing: readonly string[] | undefined,
      sha: string | null | undefined,
      hasChecks: boolean,
    ): readonly string[] | undefined => {
      if (!sha || !hasChecks) return existing;
      if (existing?.includes(sha)) return existing;
      return [...(existing ?? []), sha];
    };
    const observedFromPr = recordObservedSha(
      run.observedChecksHeadShas,
      pr.headSha,
      pr.checks.length > 0,
    );
    const next: IssueAutoFixRun = {
      ...run,
      pullRequest: ref,
      checksState: checksState(pr),
      ...(observedFromPr ? { observedChecksHeadShas: observedFromPr } : {}),
      error: null,
      status: run.status === "ci_watching" ? "ci_watching" : "pr_open",
    };
    if (pr.state === "closed") return { ...next, status: "closed" as const };
    const finishMerge = Effect.fnUntraced(function* (
      merged: PullRequestDetail,
      base: IssueAutoFixRun = next,
    ) {
      const warnings: string[] = [];
      if (settle && !terminal) return base;
      if (workflow.yoloMode) {
        const result = yield* Effect.result(closeIssue(run));
        if (result._tag === "Failure")
          return { ...base, error: "Merged. Retrying issue closure before cleanup." };
      } else if (
        workflow.closeIssueOnMerge &&
        (yield* Effect.result(closeIssue(run)))._tag === "Failure"
      )
        warnings.push("the issue could not be closed");
      if (
        workflow.deleteBranchOnMerge &&
        merged.viewerPermissions.actions.includes("delete-branch")
      ) {
        const deleted = yield* Effect.result(prs.runAction({ ...ref, action: "delete-branch" }));
        if (deleted._tag === "Failure") warnings.push("the source branch could not be deleted");
      }
      yield* cleanup(warnings);
      return {
        ...base,
        status: "merged" as const,
        error: warnings.length > 0 ? `Merged, but ${warnings.join(" and ")}.` : null,
      };
    });
    if (pr.state === "merged") return yield* finishMerge(pr);
    const authorized = live.enabled && (live.workflow.autoMergeOnCiPass || live.workflow.yoloMode);
    const repair = authorized && workflow.enablePrAutoFixCi && live.workflow.enablePrAutoFixCi;
    if (!repair && run.status === "ci_watching") {
      const stopped = yield* Effect.result(stopRepair(run));
      if (stopped._tag === "Failure")
        return { ...next, error: "Could not disarm pull request CI repair. Retrying." };
      return { ...next, status: "pr_open" as const };
    }
    if (repair && run.status !== "ci_watching") {
      const watched = yield* Effect.result(
        watches.setWatching({
          threadId,
          target: { url: pr.url },
          watching: true,
          autoFix: true,
        }),
      );
      if (watched._tag === "Failure")
        return { ...next, error: "Could not arm pull request CI repair. Retrying." };
      return { ...next, status: "ci_watching" as const };
    }
    const method = workflow.mergeMethod;
    if (
      authorized &&
      (workflow.autoMergeOnCiPass || workflow.yoloMode) &&
      pr.headSha &&
      mergeReady(pr, method)
    ) {
      if (!pinsMergeHead(pr, method))
        return {
          ...next,
          error:
            "Automatic merge skipped. This provider cannot pin the reviewed commit for this merge method.",
        };
      const freshResult = yield* Effect.result(prs.detail(ref, { bypassCache: true }));
      if (freshResult._tag === "Failure") {
        // Preserve newly observed check SHAs even when the uncached verification fails transiently.
        return { ...next, error: "Could not verify the pull request before merging. Retrying." };
      }
      const fresh = freshResult.success;
      const observedFromFresh = recordObservedSha(
        next.observedChecksHeadShas,
        fresh.headSha,
        fresh.checks.length > 0,
      );
      const verifiedNext: IssueAutoFixRun = observedFromFresh
        ? { ...next, observedChecksHeadShas: observedFromFresh }
        : next;
      if (
        fresh.provider !== pr.provider ||
        fresh.repository !== pr.repository ||
        fresh.number !== pr.number ||
        !matchesSource(fresh, run, rule)
      )
        return {
          ...verifiedNext,
          error: "Could not verify the pull request source before merging.",
        };
      if (fresh.state === "merged") return yield* finishMerge(fresh, verifiedNext);
      const hadChecksForHead = (verifiedNext.observedChecksHeadShas ?? []).includes(pr.headSha);
      if (
        fresh.headSha === pr.headSha &&
        (!hadChecksForHead || fresh.checks.length > 0) &&
        mergeReady(fresh, method)
      ) {
        const merged = yield* Effect.result(
          prs.runAction({
            ...ref,
            action: "merge",
            mergeMethod: method,
            expectedHeadSha: pr.headSha,
          }),
        );
        if (merged._tag === "Failure")
          return { ...verifiedNext, error: "Could not merge the pull request. Retrying." };
      }
      return verifiedNext;
    }
    return next;
  });
  return {
    launch,
    chooseModel,
    stop,
    stopRepair,
    observe,
    availableBranch,
    claimIssue,
    releaseClaim,
    getThreadShell: orchestrator.getThreadShell,
  };
});
