import {
  CommandId,
  ProjectId,
  PullRequestOperationError,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
  type PullRequestAutoMergeSettleInput,
  type PullRequestAutoMergeSettleResult,
  type PullRequestChecksState,
  type PullRequestUnavailableError,
  type PullRequestWatchUntil,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { findArmedAutoMergePullRequest } from "@t3tools/shared/threadPullRequests";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import {
  describeAutoMergeBlock,
  evaluatePullRequestAutoMerge,
  resolveAutoMergeMethod,
} from "../orchestration-v2/pullRequestWatch.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PullRequestService from "./PullRequestService.ts";
import { ownPullRequestRepositories, pullRequestSyncKey } from "./pullRequestSyncKey.ts";
import {
  resolveTarget,
  type PullRequestTarget,
  type PullRequestTargetError,
  type ResolvedTarget,
} from "./pullRequestTarget.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";

export class PullRequestWatchFailedError extends Schema.TaggedError<
  PullRequestWatchFailedError,
  { readonly brand: unique symbol }
>()("PullRequestWatchFailedError", { cause: Schema.Defect() }) {
  override get message(): string {
    return "Could not change whether the pull request is watched.";
  }
}

export class PullRequestWatchFromSubagentError extends Schema.TaggedError<
  PullRequestWatchFromSubagentError,
  { readonly brand: unique symbol }
>()("PullRequestWatchFromSubagentError", {}) {
  override get message(): string {
    return "This thread is a subagent, so it cannot watch pull requests. Its parent thread owns the pull request: finish your task and report back instead.";
  }
}

export class PullRequestWatchThreadNotFoundError extends Schema.TaggedError<
  PullRequestWatchThreadNotFoundError,
  { readonly brand: unique symbol }
>()("PullRequestWatchThreadNotFoundError", { threadId: ThreadId }) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}

export class PullRequestWatchService extends Context.Service<
  PullRequestWatchService,
  {
    readonly setWatching: (input: {
      readonly threadId: ThreadId;
      readonly projectId?: ProjectId | undefined;
      readonly target: PullRequestTarget;
      readonly watching: boolean;
      readonly until?: PullRequestWatchUntil | undefined;
    }) => Effect.Effect<
      ResolvedTarget & {
        readonly watching: boolean;
        readonly wasWatching: boolean;
        /** Set when the PR already ended, so no watch was registered. */
        readonly state?: "merged" | "closed";
        /** CI as the start read saw it. Checks that already passed never wake the watch. */
        readonly checksState?: PullRequestChecksState;
        /** Set when a stop leaves the thread snoozed, so it does not return to the inbox yet. */
        readonly snoozedUntil?: string;
      },
      | PullRequestWatchFailedError
      | PullRequestWatchFromSubagentError
      | PullRequestWatchThreadNotFoundError
      | PullRequestTargetError
      | PullRequestUnavailableError
    >;
    readonly setAutoMergeSettle: (
      input: PullRequestAutoMergeSettleInput,
    ) => Effect.Effect<
      PullRequestAutoMergeSettleResult,
      PullRequestOperationError | PullRequestUnavailableError
    >;
  }
>()("t3/pullRequest/PullRequestWatchService") {}

function isProjectPullRequest(
  project: OrchestrationProjectShell,
  target: { readonly host: string; readonly repository: string },
): boolean {
  const own = pullRequestSyncKey(
    { projectId: project.id, host: target.host, repository: target.repository, number: 1 },
    project.repositoryIdentity,
  );
  return (
    own !== null &&
    ownPullRequestRepositories(project.repositoryIdentity).some(
      ({ key }) => own.host === key.host && own.repository === key.repository,
    )
  );
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const random = yield* SecureRandom.SecureRandom;
  // Calls are ordered as they arrive. A start must not register its watch after a later stop
  // for the same thread and pull request, or it would undo a stop that already returned.
  let lastCall = 0;
  const inFlight = new Set<number>();
  const stoppedBy = new Map<string, number>();
  // The last stop from this service per thread and pull request, and the last call that had
  // arrived when it finished, so a start that arrived after it does not take it for a later stop.
  const lastStop = new Map<string, { readonly call: number; readonly through: number }>();

  const requireThread = Effect.fn("PullRequestWatchService.requireThread")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* engine
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new PullRequestWatchFailedError({ cause })));
    if (thread === null || thread.deletedAt !== null) {
      return yield* new PullRequestWatchThreadNotFoundError({ threadId });
    }
    return thread;
  });

  // Keep the registration span stable across the service extraction.
  const setWatching = Effect.fn("PullRequestsToolkit.setWatching")(function* (input: {
    readonly threadId: ThreadId;
    readonly projectId?: ProjectId | undefined;
    readonly target: PullRequestTarget;
    readonly watching: boolean;
    readonly until?: PullRequestWatchUntil | undefined;
  }) {
    const { watching } = input;
    const call = ++lastCall;
    inFlight.add(call);
    let stopping: string | undefined;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        inFlight.delete(call);
        if (stopping !== undefined && lastStop.get(stopping)?.call === call) {
          lastStop.set(stopping, { call, through: lastCall });
        }
        const oldest = Math.min(...inFlight);
        for (const [key, stop] of stoppedBy) if (stop < oldest) stoppedBy.delete(key);
        for (const [key, stop] of lastStop) if (stop.through < oldest) lastStop.delete(key);
      }),
    );
    const thread = yield* requireThread(input.threadId);
    const initialProjectId = input.projectId ?? thread.projectId;
    const initialProject = yield* pullRequests
      .addressedProject(initialProjectId)
      .pipe(Effect.mapError((cause) => new PullRequestWatchFailedError({ cause })));
    let target: ResolvedTarget;
    let forgeProjectId: ProjectId = initialProject?.id ?? initialProjectId;
    if (input.projectId !== undefined || initialProject?.repositoryIdentity != null) {
      target = yield* resolveTarget(input.target, initialProject);
    } else {
      const known = yield* projects
        .listShells()
        .pipe(Effect.mapError((cause) => new PullRequestWatchFailedError({ cause })));
      const urlProject =
        input.target.url === undefined &&
        input.target.host !== undefined &&
        input.target.repository !== undefined
          ? (known.find((candidate) =>
              isProjectPullRequest(candidate, {
                host: input.target.host!,
                repository: input.target.repository!,
              }),
            ) ?? initialProject)
          : initialProject;
      target = yield* resolveTarget(input.target, urlProject);
      const matched = known.find((candidate) => isProjectPullRequest(candidate, target));
      if (matched !== undefined) {
        forgeProjectId = matched.id;
      }
    }
    const visibleLinks = threadPullRequestsOf(thread).filter(
      (link) => link.source !== "stack-dismissed",
    );
    // A link made before a repository rename keeps the old name, while its URL names the new one.
    const before =
      visibleLinks.find((link) => threadPullRequestKeysEqual(link, target)) ??
      visibleLinks.find((link) => {
        const named = sourceControlDefinitions.parseChangeRequestUrl(link.url)?.link;
        return named !== undefined && threadPullRequestKeysEqual(named, target);
      });
    const key = before ?? target;
    const callKey = `${thread.id}\u0000${threadPullRequestKeyOf(key)}`;
    if (!watching) stoppedBy.set(callKey, Math.max(stoppedBy.get(callKey) ?? 0, call));
    const watchedLink = (shell: OrchestrationV2ThreadShell) =>
      threadPullRequestsOf(shell).find(
        (link) => link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, key),
      );
    if (watching && thread.lineage.relationshipToParent === "subagent") {
      return yield* new PullRequestWatchFromSubagentError();
    }
    const wasWatching = before?.watch !== undefined;
    // A watch on an ended PR could only report that it ended, so report it now instead.
    const alreadyEnded = (state: "merged" | "closed") => ({
      ...target,
      watching: false,
      wasWatching,
      state,
    });
    // A closed snapshot still gets a read below, since the PR may have reopened.
    if (watching && before?.snapshot?.state === "merged") return alreadyEnded("merged");
    // A pending rollup has no failure yet, so any failure the first read finds is news.
    let checksPendingAtStart: boolean | undefined;
    let checksStateAtStart: PullRequestChecksState | undefined;
    if (watching && !wasWatching) {
      const read = yield* pullRequests
        .summary(
          {
            projectId: forgeProjectId,
            host: target.host,
            target: target.target,
            repository: target.repository,
            number: target.number,
            allowStale: false,
          },
          { recoverTransientFailure: false, bypassCache: true },
        )
        .pipe(
          Effect.catchTags({
            // Host and transport errors can recover while the watch is active.
            // A failed read leaves the seed to the link's last sync.
            PullRequestOperationError: () => Effect.undefined,
          }),
        );
      if (read?.state === "merged" || read?.state === "closed") return alreadyEnded(read.state);
      checksPendingAtStart = read === undefined ? undefined : read.checksState === "pending";
      checksStateAtStart = read?.checksState ?? undefined;
    }
    if (watching && (stoppedBy.get(callKey) ?? 0) > call) {
      const current = yield* requireThread(thread.id);
      return { ...target, watching: watchedLink(current)?.watch !== undefined, wasWatching };
    }
    // Clients stop watches without this service, so the engine refuses the start when the link
    // was stopped since this call looked, unless by an earlier stop from this service.
    const earlierStop = lastStop.get(callKey);
    const expectedEndedWatch =
      before?.watch !== undefined &&
      earlierStop !== undefined &&
      earlierStop.call < call &&
      earlierStop.through >= call
        ? before.watch.startedAt
        : (before?.endedWatch?.startedAt ?? null);
    if (!watching) {
      stopping = callKey;
      lastStop.set(callKey, { call, through: Infinity });
    }
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    yield* engine
      .dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`server:mcp-pr-watch:${thread.id}:${uuid}`),
        threadId: thread.id,
        host: key.host,
        target: before?.target ?? target.target,
        repository: key.repository,
        number: key.number,
        watching,
        ...(watching ? { link: { url: target.url, source: "agent" as const } } : {}),
        ...(watching && input.until !== undefined && { until: input.until }),
        ...(watching && { expectedEndedWatch }),
        ...(watching && checksPendingAtStart !== undefined
          ? { checksPending: checksPendingAtStart }
          : {}),
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause as Cause.Cause<never>)
            : Effect.fail(new PullRequestWatchFailedError({ cause })),
        ),
      );
    const after = yield* requireThread(thread.id);
    const now = yield* DateTime.now;
    const snoozedUntil =
      !watching && after.snoozedUntil != null && DateTime.isGreaterThan(after.snoozedUntil, now)
        ? DateTime.formatIso(after.snoozedUntil)
        : undefined;
    return {
      ...target,
      watching: watchedLink(after)?.watch !== undefined,
      wasWatching,
      ...(checksStateAtStart !== undefined && { checksState: checksStateAtStart }),
      ...(snoozedUntil !== undefined && { snoozedUntil }),
    };
  }, Effect.scoped);

  const settleThread = Effect.fn("PullRequestWatchService.settleThread")(function* (
    threadId: ThreadId,
  ) {
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    yield* engine
      .dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`server:pr-auto-merge-settle:${threadId}:${uuid}`),
        threadId,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new PullRequestOperationError({
              operation: "setAutoMergeSettle",
              detail: "Could not settle the thread after merging the pull request.",
              cause,
            }),
        ),
      );
  });

  const setAutoMergeSettle = Effect.fn("PullRequestWatchService.setAutoMergeSettle")(function* (
    input: PullRequestAutoMergeSettleInput,
  ) {
    const call = ++lastCall;
    inFlight.add(call);
    let stopping: string | undefined;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        inFlight.delete(call);
        if (stopping !== undefined && lastStop.get(stopping)?.call === call) {
          lastStop.set(stopping, { call, through: lastCall });
        }
        const oldest = Math.min(...inFlight);
        for (const [key, stop] of stoppedBy) if (stop < oldest) stoppedBy.delete(key);
        for (const [key, stop] of lastStop) if (stop.through < oldest) lastStop.delete(key);
      }),
    );

    const thread = yield* engine.getThreadShell(input.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new PullRequestOperationError({
            operation: "setAutoMergeSettle",
            detail: "Could not read thread state.",
            cause,
          }),
      ),
    );
    if (thread === null || thread.deletedAt !== null) {
      return yield* new PullRequestOperationError({
        operation: "setAutoMergeSettle",
        detail: `Thread ${input.threadId} was not found.`,
        reason: "not-found",
      });
    }
    if (input.enabled) {
      if (thread.lineage.relationshipToParent === "subagent") {
        return yield* new PullRequestOperationError({
          operation: "setAutoMergeSettle",
          detail: "Subagent threads cannot arm pull request auto-merge.",
        });
      }
      if (
        thread.settledOverride === "settled" ||
        thread.settledAt !== null ||
        thread.archivedAt !== null
      ) {
        return yield* new PullRequestOperationError({
          operation: "setAutoMergeSettle",
          detail: "Settled or archived threads cannot arm pull request auto-merge.",
        });
      }
    }

    const visibleLinks = threadPullRequestsOf(thread).filter(
      (link) => link.source !== "stack-dismissed",
    );
    const hasExplicitTarget =
      input.url !== undefined || input.number !== undefined || input.repository !== undefined;
    const implicitLink = hasExplicitTarget
      ? undefined
      : input.enabled
        ? (findArmedAutoMergePullRequest(visibleLinks) ??
          visibleLinks.find((link) => link.snapshot === null || link.snapshot.state === "open"))
        : (findArmedAutoMergePullRequest(visibleLinks) ??
          visibleLinks.find((link) => link.watch !== undefined) ??
          visibleLinks.find((link) => link.snapshot === null || link.snapshot.state === "open"));
    const fallbackLinked =
      hasExplicitTarget || implicitLink !== undefined
        ? null
        : (thread.branchPullRequest ?? thread.linkedPullRequest ?? null);

    const requestedTarget: PullRequestTarget = hasExplicitTarget
      ? {
          ...(input.url !== undefined ? { url: input.url } : {}),
          ...(input.host !== undefined ? { host: input.host } : {}),
          ...(input.target !== undefined ? { target: input.target } : {}),
          ...(input.repository !== undefined ? { repository: input.repository } : {}),
          ...(input.number !== undefined ? { number: input.number } : {}),
        }
      : implicitLink !== undefined
        ? { url: implicitLink.url }
        : fallbackLinked !== null
          ? { url: fallbackLinked.url }
          : {};

    if (
      requestedTarget.url === undefined &&
      requestedTarget.number === undefined &&
      requestedTarget.repository === undefined
    ) {
      return yield* new PullRequestOperationError({
        operation: "setAutoMergeSettle",
        detail: input.enabled
          ? "This thread has no open pull request to merge."
          : "No auto-merge watch is active on this thread.",
      });
    }

    const initialProjectId = input.projectId ?? fallbackLinked?.projectId ?? thread.projectId;
    const initialProject = yield* pullRequests.addressedProject(initialProjectId).pipe(
      Effect.mapError(
        (cause) =>
          new PullRequestOperationError({
            operation: "setAutoMergeSettle",
            detail: "Could not resolve the thread's project.",
            cause,
          }),
      ),
    );
    let target: ResolvedTarget;
    let forgeProjectId: ProjectId = initialProject?.id ?? initialProjectId;
    const mapTargetError = (cause: PullRequestTargetError) =>
      new PullRequestOperationError({
        operation: "setAutoMergeSettle",
        detail: cause.message,
        cause,
      });
    if (input.projectId !== undefined || initialProject?.repositoryIdentity != null) {
      target = yield* resolveTarget(requestedTarget, initialProject).pipe(
        Effect.mapError(mapTargetError),
      );
    } else {
      const known = yield* projects.listShells().pipe(
        Effect.mapError(
          (cause) =>
            new PullRequestOperationError({
              operation: "setAutoMergeSettle",
              detail: "Could not inspect projects for this pull request.",
              cause,
            }),
        ),
      );
      const urlProject =
        requestedTarget.url === undefined &&
        requestedTarget.host !== undefined &&
        requestedTarget.repository !== undefined
          ? (known.find((candidate) =>
              isProjectPullRequest(candidate, {
                host: requestedTarget.host!,
                repository: requestedTarget.repository!,
              }),
            ) ?? initialProject)
          : initialProject;
      target = yield* resolveTarget(requestedTarget, urlProject).pipe(
        Effect.mapError(mapTargetError),
      );
      const matched = known.find((candidate) => isProjectPullRequest(candidate, target));
      if (matched !== undefined) forgeProjectId = matched.id;
    }

    const before =
      visibleLinks.find((link) => threadPullRequestKeysEqual(link, target)) ??
      visibleLinks.find((link) => {
        const named = sourceControlDefinitions.parseChangeRequestUrl(link.url)?.link;
        return named !== undefined && threadPullRequestKeysEqual(named, target);
      });
    const key = before ?? target;
    const callKey = `${thread.id}\u0000${threadPullRequestKeyOf(key)}`;

    if (!input.enabled) {
      stoppedBy.set(callKey, Math.max(stoppedBy.get(callKey) ?? 0, call));
      stopping = callKey;
      lastStop.set(callKey, { call, through: Infinity });
      if (before?.watch !== undefined) {
        const uuid = yield* random.uuidV4().pipe(Effect.orDie);
        yield* engine
          .dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`server:pr-auto-merge-cancel:${thread.id}:${uuid}`),
            threadId: thread.id,
            host: key.host,
            target: before.target ?? target.target,
            repository: key.repository,
            number: key.number,
            watching: false,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new PullRequestOperationError({
                  operation: "setAutoMergeSettle",
                  detail: "Could not cancel auto-merge on this pull request.",
                  cause,
                }),
            ),
          );
      }
      return {
        status: "cancelled" as const,
        host: key.host,
        repository: key.repository,
        number: key.number,
        url: before?.url ?? target.url,
      };
    }

    const reference = {
      projectId: forgeProjectId,
      host: target.host,
      target: target.target,
      repository: target.repository,
      number: target.number,
    };
    yield* pullRequests.invalidate({ reference }, { notifyReaders: false }).pipe(Effect.ignore);
    const detail = yield* pullRequests.detail({ ...reference, allowStale: false });
    const projectDefaultMergeMethod = Option.isSome(serverSettings)
      ? yield* serverSettings.value.getSettings.pipe(
          Effect.map(
            (settings) =>
              resolveProjectSettings(settings, forgeProjectId).settings.pullRequestMergeMethod,
          ),
          Effect.orElseSucceed(() => null),
        )
      : null;

    // Abort if a later cancel or thread lifecycle change arrived while reading remote PR state.
    if ((stoppedBy.get(callKey) ?? 0) > call) {
      return {
        status: "cancelled" as const,
        host: key.host,
        repository: key.repository,
        number: key.number,
        url: before?.url ?? target.url,
      };
    }
    const latestThread = yield* engine.getThreadShell(thread.id).pipe(
      Effect.mapError(
        (cause) =>
          new PullRequestOperationError({
            operation: "setAutoMergeSettle",
            detail: "Could not read thread state.",
            cause,
          }),
      ),
    );
    if (
      latestThread === null ||
      latestThread.deletedAt !== null ||
      latestThread.archivedAt !== null ||
      latestThread.settledOverride === "settled" ||
      latestThread.settledAt !== null ||
      latestThread.handoff?.state === "departing" ||
      latestThread.handoff?.state === "departed"
    ) {
      return {
        status: "cancelled" as const,
        host: key.host,
        repository: key.repository,
        number: key.number,
        url: before?.url ?? target.url,
      };
    }
    const latestLink = threadPullRequestsOf(latestThread).find(
      (link) => link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, key),
    );
    if (before?.watch?.autoMerge !== undefined && latestLink?.watch?.autoMerge === undefined) {
      return {
        status: "cancelled" as const,
        host: key.host,
        repository: key.repository,
        number: key.number,
        url: before.url,
      };
    }

    const mergeMethod = resolveAutoMergeMethod(
      detail,
      input.mergeMethod,
      projectDefaultMergeMethod,
    );
    const decision = evaluatePullRequestAutoMerge({ detail, isArmTime: true });
    if (decision.kind === "already-merged") {
      yield* settleThread(thread.id);
      return {
        status: "already-merged" as const,
        host: key.host,
        repository: key.repository,
        number: key.number,
        url: target.url,
      };
    }
    if (decision.kind === "blocked") {
      return yield* new PullRequestOperationError({
        operation: "setAutoMergeSettle",
        detail: describeAutoMergeBlock(decision.reason, decision.detail),
      });
    }
    if (decision.kind === "ready-to-merge") {
      const mergeSummary = yield* pullRequests.runAction({
        ...reference,
        action: "merge",
        replyWithSummary: true,
        ...(detail.headSha ? { expectedHeadSha: detail.headSha } : {}),
        ...(mergeMethod !== undefined ? { mergeMethod } : {}),
      });
      yield* pullRequests.invalidate({ reference }, { notifyReaders: true }).pipe(Effect.ignore);
      if (mergeSummary === undefined || mergeSummary.state === "merged") {
        yield* settleThread(thread.id);
        return {
          status: "merged" as const,
          host: key.host,
          repository: key.repository,
          number: key.number,
          url: target.url,
          ...(mergeMethod !== undefined ? { mergeMethod } : {}),
        };
      }
      // Enqueueing into a merge queue leaves the PR open; fall through to arm the watch until merged.
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    yield* engine
      .dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`server:pr-auto-merge-arm:${thread.id}:${uuid}`),
        threadId: thread.id,
        host: key.host,
        target: before?.target ?? target.target,
        repository: key.repository,
        number: key.number,
        watching: true,
        until: "merged",
        checksPending: true,
        ...(detail.headSha ? { headSha: detail.headSha } : {}),
        link: { url: target.url, source: "manual" },
        autoMerge: {
          settleOnMerge: true,
          armedAt: nowIso,
          ...(mergeMethod !== undefined ? { mergeMethod } : {}),
          ...(detail.headSha ? { pinnedHeadSha: detail.headSha } : {}),
        },
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new PullRequestOperationError({
              operation: "setAutoMergeSettle",
              detail: "Could not arm auto-merge on this pull request.",
              cause,
            }),
        ),
      );
    return {
      status: "armed" as const,
      host: key.host,
      repository: key.repository,
      number: key.number,
      url: before?.url ?? target.url,
      ...(mergeMethod !== undefined ? { mergeMethod } : {}),
    };
  }, Effect.scoped);

  return PullRequestWatchService.of({ setWatching, setAutoMergeSettle });
});

export const layer = Layer.effect(PullRequestWatchService, make);
