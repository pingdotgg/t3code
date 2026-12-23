import { CheckpointScopeId, GitRefName, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as CheckpointCapture from "./CheckpointCaptureService.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const REPOSITORY_REFRESH_CONCURRENCY = 4;

export class RunFinalizationError extends Schema.TaggedError<RunFinalizationError>()(
  "RunFinalizationError",
  {
    threadId: ThreadId,
    runId: RunId,
    scopeId: CheckpointScopeId,
    operation: Schema.Literals(["capture-checkpoint", "refresh-workspace"]),
    cause: Schema.Defect(),
  },
) {}

export class RunFinalizationRefreshError extends Schema.TaggedError<RunFinalizationRefreshError>()(
  "RunFinalizationRefreshError",
  { cwd: Schema.String, cause: Schema.Defect() },
) {}

export class RunFinalizationObserver extends Context.Reference<{
  readonly refreshAfterTurn: (projectId: ProjectId) => Effect.Effect<void>;
  readonly refresh: (input: {
    readonly cwd: string;
    readonly threadId: ThreadId;
    readonly runId: RunId;
  }) => Effect.Effect<void, RunFinalizationRefreshError>;
  /** Local status of the tracked repositories a run checkpointed. Returns before it finishes. */
  readonly refreshRepositories: (input: {
    readonly threadId: ThreadId;
    readonly cwds: ReadonlyArray<string>;
  }) => Effect.Effect<void>;
}>("t3/orchestration-v2/RunFinalizationObserver", {
  defaultValue: () => ({
    refresh: () => Effect.void,
    refreshAfterTurn: () => Effect.void,
    refreshRepositories: () => Effect.void,
  }),
}) {}

export class RunFinalizationService extends Context.Service<
  RunFinalizationService,
  {
    readonly finalize: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly scopeId: CheckpointScopeId;
    }) => Effect.Effect<void, RunFinalizationError>;
  }
>()("t3/orchestration-v2/RunFinalizationService") {}

const make = Effect.gen(function* () {
  const checkpointCapture = yield* CheckpointCapture.CheckpointCaptureServiceV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const observer = yield* RunFinalizationObserver;
  const refreshes = yield* FiberSet.make<void>();

  const finalize: RunFinalizationService["Service"]["finalize"] = Effect.fn(
    "RunFinalizationService.finalize",
  )(function* (input) {
    yield* checkpointCapture
      .execute(input)
      .pipe(
        Effect.mapError(
          (cause) => new RunFinalizationError({ ...input, operation: "capture-checkpoint", cause }),
        ),
      );
    const refresh = yield* projections
      .getCheckpointRefresh(input.threadId, input.runId)
      .pipe(
        Effect.mapError(
          (cause) => new RunFinalizationError({ ...input, operation: "refresh-workspace", cause }),
        ),
      );
    const cwd = refresh.scopes.find((scope) => scope.id === input.scopeId)?.cwd;
    if (cwd !== undefined) {
      // The refresh only updates the display, so the thread's next turn must not wait for it.
      // Never replaced by a newer one: back-to-back turns would interrupt each before it publishes.
      yield* observer.refresh({ cwd, threadId: input.threadId, runId: input.runId }).pipe(
        Effect.catchTags({
          RunFinalizationRefreshError: (cause) =>
            Effect.logWarning("Failed to refresh workspace after checkpoint capture", {
              ...input,
              cause,
            }),
        }),
        FiberSet.run(refreshes),
      );
    }
    const cwds = refresh.scopes.flatMap((scope) => (scope.hasCheckpointForRun ? [scope.cwd] : []));
    if (cwds.length > 0) yield* observer.refreshRepositories({ threadId: input.threadId, cwds });
  });
  return RunFinalizationService.of({ finalize });
});

export const layer = Layer.effect(RunFinalizationService, make);

export function shouldRefreshPullRequestStatus(input: {
  readonly refName: string | null;
  readonly isDefaultRef: boolean;
  readonly threadBranch: string | null;
  readonly activeRunId: RunId | null;
  readonly completedRunId: RunId;
}): boolean {
  if (input.refName === null || input.isDefaultRef) return false;
  if (input.threadBranch !== input.refName) return false;
  if (input.activeRunId !== null && input.activeRunId !== input.completedRunId) return false;
  return true;
}

const SHELL = /(?:^|[\\/])(?:(?:ba|z|da)?sh|pwsh|powershell)(?:\.exe)?$/i;
const BRANCH_CREATING_FLAGS = new Set(["-b", "-B", "-c", "-C", "--create", "--force-create"]);
const NOT_A_SWITCH_FLAGS = new Set(["-p", "--patch", "-d", "--detach"]);

const isQuote = (character: string | undefined) => character === '"' || character === "'";
function unquoted(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && isQuote(word[start])) start++;
  while (end > start && isQuote(word[end - 1])) end--;
  return word.slice(start, end);
}

/**
 * The ref the last `git checkout` or `git switch` in a shell command asks `cwd` to be on, or
 * null when it has none. A command that only mentions a branch (`git diff <branch>`,
 * `git checkout <branch> -- <file>`) names no target.
 */
export function requestedBranchSwitch(command: string, cwd: string): string | null {
  let target: string | null = null;
  let elsewhere = false;
  for (const segment of command.split(/[;|()\n]|&&|&(?=\s|$)/)) {
    const raw = segment.split(/\s+/);
    const words = raw
      .filter((word, index) => !/^\d?[<>]/.test(word) && !/^\d?[<>]+$/.test(raw[index - 1] ?? ""))
      .map(unquoted)
      .filter((word) => word !== "");
    let at = 0;
    while (/^\w+=/.test(words[at] ?? "")) at++;
    if (SHELL.test(words[at] ?? "")) {
      at++;
      while (words[at]?.startsWith("-")) at++;
    }
    if (words[at] === "cd" || words[at] === "pushd") {
      elsewhere = words[at + 1] !== cwd && words[at + 1] !== ".";
      continue;
    }
    if (words[at++] !== "git") continue;
    let otherRepository = elsewhere;
    while (words[at]?.startsWith("-")) {
      const flag = words[at]!;
      if (flag === "-C") otherRepository = words[at + 1] !== cwd && words[at + 1] !== ".";
      if (flag.startsWith("--git-dir") || flag.startsWith("--work-tree")) otherRepository = true;
      at += flag === "-C" || flag === "-c" ? 2 : 1;
    }
    if (otherRepository || (words[at] !== "checkout" && words[at] !== "switch")) continue;
    const args = words.slice(at + 1);
    const pathSeparator = args.indexOf("--");
    if (pathSeparator !== -1 && pathSeparator < args.length - 1) continue;
    if (args.some((arg) => NOT_A_SWITCH_FLAGS.has(arg))) continue;
    const created = args.findIndex((arg) => BRANCH_CREATING_FLAGS.has(arg));
    const refs = args.filter((arg) => arg === "-" || !arg.startsWith("-"));
    if (created !== -1) target = args[created + 1] ?? null;
    else if (refs.length === 1) target = refs[0]!;
  }
  return target;
}

export const layerObserver = Layer.effect(
  RunFinalizationObserver,
  Effect.gen(function* () {
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    const vcsStatus = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const pullRequests = yield* PullRequestService.PullRequestService;
    const projects = yield* ProjectService.ProjectService;
    const enrichment = yield* ProjectEnrichment.ProjectEnrichmentService;
    const eventSink = yield* EventSink.EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    // The project folder is shared, so a thread follows a checkout only when its own run asked
    // for it: another thread or a terminal may have moved the folder while this one only read.
    const followAgentCheckout = Effect.fn("RunFinalizationService.followAgentCheckout")(
      function* (input: {
        readonly cwd: string;
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly from: string;
        readonly to: string;
      }) {
        // Only the run's last request counts: after `git checkout b` then `git checkout a`, a
        // folder found on `b` was moved by someone else.
        const requested = (yield* projections.getRunBranchSwitchCommands(
          input.threadId,
          input.runId,
        ))
          .map((command) => requestedBranchSwitch(command, input.cwd))
          .findLast((target) => target !== null);
        if (requested !== input.to) return false;
        return yield* threadCommands.withLock(
          input.threadId,
          Effect.gen(function* () {
            const thread = yield* projections.findThread(input.threadId);
            if (
              thread === null ||
              thread.deletedAt !== null ||
              thread.worktreePath !== null ||
              thread.branch !== input.from
            ) {
              return false;
            }
            const now = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: yield* ids.allocate.event({ threadId: input.threadId }),
                  type: "thread.metadata-updated",
                  threadId: input.threadId,
                  occurredAt: now,
                  payload: { ...thread, branch: GitRefName.make(input.to), updatedAt: now },
                },
              ],
            });
            return true;
          }),
        );
      },
    );
    const pullRequestLookups = yield* FiberMap.make<string>();
    const repositoryRefreshes = yield* FiberMap.make<ThreadId>();
    const repositoryBatches = new WeakMap<
      Fiber.Fiber<unknown, unknown>,
      { readonly cwds: ReadonlyArray<string>; readonly finished: Set<string> }
    >();
    const identityRefreshes = yield* FiberMap.make<ProjectId>();
    // A turn can add the first remote (`git remote add`, `gh repo create --push`), which the
    // enrichment and resolver caches would otherwise keep reporting as missing for a minute.
    const refreshMissingRepositoryIdentity = Effect.fn(
      "RunFinalizationService.refreshMissingRepositoryIdentity",
    )(
      function* (projectId: ProjectId) {
        const project = yield* projects.getById(projectId);
        if (Option.isNone(project)) return;
        const { workspaceRoot } = project.value;
        if ((yield* enrichment.readRepositoryIdentity(workspaceRoot)) !== null) return;
        yield* enrichment.refreshRepositoryIdentity(workspaceRoot);
      },
      (effect, projectId) =>
        effect.pipe(
          Effect.catch((error) =>
            Effect.logWarning("failed to refresh repository identity after run completion", {
              projectId,
              detail: error.message,
            }),
          ),
        ),
    );
    return {
      refreshAfterTurn: pullRequests.refreshAfterTurn,
      // A project can track dozens of repositories, so the next turn must not wait for them all.
      // A newer turn's refresh replaces a running one, so an older read cannot publish last, and
      // takes over the repositories it had not finished.
      refreshRepositories: Effect.fn("RunFinalizationService.refreshRepositories")(function* ({
        threadId,
        cwds,
      }) {
        const running = yield* FiberMap.get(repositoryRefreshes, threadId);
        const replaced = Option.isSome(running) ? repositoryBatches.get(running.value) : undefined;
        const unfinished =
          replaced?.cwds.filter((cwd) => !replaced.finished.has(cwd) && !cwds.includes(cwd)) ?? [];
        const batch = {
          cwds: unfinished.length === 0 ? cwds : [...cwds, ...unfinished],
          finished: new Set<string>(),
        };
        const fiber = yield* Effect.forEach(
          batch.cwds,
          (cwd) =>
            vcsStatus.refreshLocalStatus(cwd).pipe(
              Effect.catch((error) =>
                Effect.logWarning("failed to refresh repository status after run completion", {
                  threadId,
                  cwd,
                  detail: error.message,
                }),
              ),
              Effect.andThen(Effect.sync(() => batch.finished.add(cwd))),
            ),
          { concurrency: REPOSITORY_REFRESH_CONCURRENCY, discard: true },
        ).pipe(FiberMap.run(repositoryRefreshes, threadId));
        repositoryBatches.set(fiber, batch);
      }),
      refresh: Effect.fn("RunFinalizationService.refresh")(
        function* ({ cwd, threadId, runId }) {
          const [, local] = yield* Effect.all(
            [workspaceEntries.refresh(cwd, "passive"), vcsStatus.refreshLocalStatus(cwd)],
            { concurrency: "unbounded" },
          );
          const thread = yield* projections.getThreadShell(threadId);
          if (!thread) return;
          // Forge discovery probes can take seconds; like the PR lookup, the next turn must not wait.
          yield* refreshMissingRepositoryIdentity(thread.projectId).pipe(
            FiberMap.run(identityRefreshes, thread.projectId),
          );
          const followed =
            thread.worktreePath === null &&
            thread.branch !== null &&
            local.refName !== null &&
            thread.branch !== local.refName &&
            (yield* followAgentCheckout({
              cwd,
              threadId,
              runId,
              from: thread.branch,
              to: local.refName,
            }));
          if (
            !shouldRefreshPullRequestStatus({
              refName: local.refName,
              isDefaultRef: local.isDefaultRef,
              threadBranch: followed ? local.refName : thread.branch,
              activeRunId: thread.activeRunId,
              completedRunId: runId,
            })
          ) {
            return;
          }
          // The forge CLI can take minutes, so the next turn must not wait for it. A newer
          // turn's lookup replaces a running one instead of queueing behind the cwd's lock.
          yield* vcsStatus.refreshPullRequestStatus(cwd).pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to refresh pull request status after run completion", {
                threadId,
                cwd,
                detail: error.message,
              }),
            ),
            FiberMap.run(pullRequestLookups, cwd),
          );
        },
        (effect, { cwd }) =>
          effect.pipe(Effect.mapError((cause) => new RunFinalizationRefreshError({ cwd, cause }))),
      ),
    };
  }),
);
