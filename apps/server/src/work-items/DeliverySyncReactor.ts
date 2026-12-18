import {
  isMeituanServiceEnabled,
  WorkItem,
  WorkItemError,
  WorkItemDelivery,
  WorkItemId,
  RequirementIssueError,
  type OrchestrationV2ThreadShell,
  type WorkItemMutationResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as MeituanExternalStatusCache from "../persistence/MeituanExternalStatusCache.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as Issues from "../sourceControl/IssueService.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  canonicalPullRequestKeyFromUrl,
  pullRequestUrlMatchesLink,
  pullRequestUrlsMatch,
} from "../sourceControl/threadPullRequests.ts";
import * as WorkItems from "./WorkItemService.ts";
import * as Mcm from "./McmReleaseService.ts";
import {
  decideDelivery,
  isReleaseSkipped,
  resolveDeliveryWorkItemStatus,
} from "./deliveryDecision.ts";
import * as Settings from "../serverSettings.ts";
import { routineSpan } from "@t3tools/shared/observability";

export class DeliverySyncReactor extends Context.Service<
  DeliverySyncReactor,
  {
    readonly drain: () => Effect.Effect<void>;
    readonly refresh: (id: WorkItemId) => Effect.Effect<WorkItemMutationResult, WorkItemError>;
  }
>()("t3/work-items/DeliverySyncReactor") {}

const isWorkItemError = Schema.is(WorkItemError);
const sameDelivery = Schema.toEquivalence(WorkItemDelivery);
const isIssueError = Schema.is(RequirementIssueError);
const isMcmError = Schema.is(Mcm.McmReleaseError);

const evidencePrKey = (delivery: WorkItemDelivery): string =>
  delivery.scope.requiredPullRequests
    .map((url) =>
      delivery.evidence.pullRequests.some((pr) => pullRequestUrlsMatch(pr.url, url) && pr.merged)
        ? "1"
        : "0",
    )
    .join("");

// Only a locally invalid plan id is unfixable at this version. A remote "not found" may be a
// missing dependency, so it keeps the bounded backoff, as does a disabled integration.
const isNonRetryableForVersion = (cause: unknown): boolean =>
  isMcmError(cause) && cause.reason === "invalid-plan";

type RefreshOutcome =
  | { readonly kind: "skipped" }
  | { readonly kind: "synced" }
  | {
      readonly kind: "partial_missing_plans";
      readonly error: Mcm.McmReleaseError;
    };

// A missing or unauthorized plan may be a transient lookup or a stale dependency, so it retries a
// few times. A plan that stays missing or forbidden is unlikely to recover without a new version
// or an explicit refresh, so this version is parked once the threshold is reached.
const MAX_TERMINAL_MCM_FAILURE_ATTEMPTS = 3;
const MISSING_COMPLETION_STATE_SYNC_ERROR = "Choose the completed state for this ONES workflow.";

const isConfirmableTerminalMcmFailure = (cause: unknown): boolean =>
  isMcmError(cause) && (cause.reason === "not-found" || cause.reason === "forbidden");

const syncErrorMessage = (error: unknown): string => {
  if (isIssueError(error)) {
    const operation = error.operation === "setState" ? "setState" : "read";
    return `Could not synchronize delivery: issue ${operation} (${error.reason}). ${error.message}`;
  }
  if (isMcmError(error)) return `Could not synchronize delivery: ${error.message}`;
  if (isWorkItemError(error)) return `Could not synchronize delivery: work item ${error.code}.`;
  return "Could not synchronize delivery. Check access to PRs, MCM and the issue platform.";
};

export const layer = Layer.effect(
  DeliverySyncReactor,
  Effect.gen(function* () {
    const items = yield* WorkItems.WorkItemService;
    const threads = yield* Threads.ThreadManagementService;
    const issues = yield* Issues.IssueService;
    const mcm = yield* Mcm.McmReleaseService;
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* Settings.ServerSettingsService;
    const pullRequestsService = yield* Effect.serviceOption(PullRequestService.PullRequestService);
    const meituanCache = yield* Effect.serviceOption(
      MeituanExternalStatusCache.MeituanExternalStatusCache,
    );
    const serial = yield* Semaphore.make(1);
    const drainSerial = yield* Semaphore.make(1);

    const cachedMeituanPrMerged = Effect.fnUntraced(function* (link: {
      readonly host: string;
      readonly repository: string;
      readonly number: number;
    }) {
      if (Option.isNone(meituanCache)) return null;
      const cached = yield* meituanCache.value.get({
        service: "sourceControl",
        kind: "pr",
        canonicalKey: MeituanExternalStatusCache.meituanPrCacheKey(link),
        ttlMs: (entry) =>
          entry.state === "closed"
            ? MeituanExternalStatusCache.MEITUAN_PR_CLOSED_TTL_MS
            : MeituanExternalStatusCache.MEITUAN_PR_OPEN_TTL_MS,
      });
      return Option.isSome(cached) ? cached.value.state === "merged" : null;
    });

    const resolveRequiredPullRequestMerged = Effect.fnUntraced(function* (
      item: WorkItem,
      sourceThreads: ReadonlyArray<OrchestrationV2ThreadShell | null>,
      url: string,
      forceRefresh: boolean,
      localOnly = false,
    ) {
      const matching = sourceThreads.flatMap((thread) =>
        thread === null
          ? []
          : (thread.pullRequests ?? [])
              .filter((link) => pullRequestUrlMatchesLink(url, link))
              .map((link) => ({ thread, link })),
      );
      const mergedInThread = matching.some(({ link }) => link.snapshot?.state === "merged");
      if (!forceRefresh && mergedInThread) return true;
      const parsed = sourceControlDefinitions.parseChangeRequestUrl(url);
      if (!forceRefresh && parsed !== null && parsed.definition.kind === "meituan") {
        const cached = yield* cachedMeituanPrMerged(parsed.link);
        if (cached !== null) return cached;
      }
      if (localOnly) return null;
      const needsProvider =
        forceRefresh ||
        matching.every(
          ({ thread, link }) =>
            link.snapshot === null ||
            thread.settledOverride === "settled" ||
            thread.settledAt !== null,
        );
      const pullRequestKey = canonicalPullRequestKeyFromUrl(url);
      if (Option.isSome(pullRequestsService) && pullRequestKey !== null && needsProvider) {
        const summary = yield* pullRequestsService.value
          .summary(
            { projectId: item.projectId, ...pullRequestKey },
            { bypassCache: forceRefresh, recoverTransientFailure: false },
          )
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Failed to resolve pull request state for delivery", {
                projectId: item.projectId,
                number: pullRequestKey.number,
                cause,
              }).pipe(Effect.as(null)),
            ),
          );
        return summary === null ? null : summary.state === "merged";
      }
      if (!needsProvider) return mergedInThread;
      return matching.some(({ link }) => link.snapshot !== null) ? mergedInThread : null;
    });

    const refresh = Effect.fn("DeliverySyncReactor.refresh")(function* (
      initial: WorkItem,
      // Reports each version this attempt wrote, so a failure handler can tell its own update from
      // a concurrent external edit without stamping a stale error on the newer version.
      onWritten?: (item: WorkItem) => void,
      options?: { readonly forceRefresh?: boolean },
    ) {
      const forceRefresh = options?.forceRefresh === true;
      let item = initial;
      if (item.delivery === undefined || item.archived) return { kind: "skipped" } as const;
      if (
        item.delivery.issue.provider === "meituan" &&
        !isMeituanServiceEnabled(yield* settings.getSettings, "requirements")
      )
        return { kind: "skipped" } as const;
      let delivery: WorkItemDelivery = item.delivery;
      const scope = delivery.scope;
      if (scope.confirmedRevision !== scope.revision && !delivery.reopenRequest) {
        if (scope.requiredPullRequests.length === 0) return { kind: "skipped" } as const;
        // An unconfirmed scope may refresh PR merge evidence locally (or from the provider on an
        // explicit refresh), but must never read or write the external issue or query MCM.
        const sourceThreads = yield* Effect.forEach(item.sources, (source) =>
          threads.getThreadShell(source.threadId),
        );
        const pullRequests = yield* Effect.forEach(
          scope.requiredPullRequests,
          (url) =>
            resolveRequiredPullRequestMerged(
              item,
              sourceThreads,
              url,
              forceRefresh,
              !forceRefresh,
            ).pipe(
              Effect.map((merged) => {
                const previousMerged =
                  delivery.evidence.pullRequests.find((pr) => pullRequestUrlsMatch(pr.url, url))
                    ?.merged ?? false;
                return { url, merged: merged ?? previousMerged };
              }),
            ),
          { concurrency: 2 },
        );
        const evidenceChanged =
          pullRequests.length !== delivery.evidence.pullRequests.length ||
          pullRequests.some((pr, index) => {
            const current = delivery.evidence.pullRequests[index];
            return current === undefined || current.url !== pr.url || current.merged !== pr.merged;
          });
        const clearSyncError = delivery.syncError !== undefined && delivery.syncError !== null;
        if (evidenceChanged || clearSyncError) {
          item = yield* items.recordDelivery(item.id, item.version, {
            ...delivery,
            evidence: { ...delivery.evidence, pullRequests },
            ...(clearSyncError ? { syncError: null } : {}),
            ...(forceRefresh ? { lastSyncedAt: DateTime.formatIso(yield* DateTime.now) } : {}),
          });
          onWritten?.(item);
        }
        return { kind: "synced" } as const;
      }
      const releaseSkipped = isReleaseSkipped(delivery);
      const bypassIssueCache =
        forceRefresh ||
        delivery.reopenRequest !== undefined ||
        delivery.syncedRevision !== undefined ||
        delivery.externalStateCategory === "done" ||
        (releaseSkipped && delivery.syncedRevision === undefined);
      const target = {
        projectId: item.projectId,
        provider: delivery.issue.provider,
        scope: delivery.issue.repository,
        id: delivery.issue.id,
      };
      let detail = yield* issues.read({
        ...target,
        includeTransitions: false,
        ...(bypassIssueCache ? { forceRefresh: true } : {}),
      });
      if (delivery.reopenRequest) {
        if (delivery.reopenRequest.scopeRevision !== scope.revision)
          return { kind: "skipped" } as const;
        const current = yield* items.get(item.id);
        if (current.version !== item.version) return { kind: "skipped" } as const;
        if (detail.stateCategory === "done")
          yield* issues.setState({ ...target, state: delivery.reopenRequest.state });
        const verified = yield* issues.read({
          ...target,
          includeTransitions: false,
          forceRefresh: true,
        });
        if (verified.stateCategory === "done")
          return yield* new WorkItemError({
            code: "execution",
            message: "The issue could not be reopened.",
          });
        item = yield* items.recordDelivery(item.id, item.version, {
          ...delivery,
          reopenRequest: undefined,
          releaseSkippedRevision: undefined,
          syncedRevision: undefined,
          externalState: verified.state,
          externalStateCategory: verified.stateCategory,
          syncError: null,
          scope: { ...scope, confirmedRevision: null },
          evidence: { ...delivery.evidence, anomaly: null },
        });
        if (item.delivery) delivery = item.delivery;
        onWritten?.(item);
        return { kind: "synced" } as const;
      }
      const sourceThreads = yield* Effect.forEach(item.sources, (source) =>
        threads.getThreadShell(source.threadId),
      );
      const planResults = releaseSkipped
        ? []
        : yield* Effect.forEach(
            delivery.evidence.planIds,
            (planId) =>
              mcm.read(planId, scope.changedServices, { forceRefresh }).pipe(
                Effect.map((releases) => ({
                  releases,
                  missing: null as {
                    readonly planId: string;
                    readonly error: Mcm.McmReleaseError;
                  } | null,
                })),
                Effect.catchIf(
                  (cause) => isMcmError(cause) && cause.reason === "not-found",
                  (cause) =>
                    Effect.logWarning("delivery.mcm-plan-not-found", {
                      id: item.id,
                      planId,
                      cause,
                    }).pipe(
                      Effect.as({
                        releases: delivery.evidence.releases.filter(
                          (release) => release.planId === planId,
                        ),
                        missing: { planId, error: cause },
                      }),
                    ),
                ),
              ),
            { concurrency: 2 },
          );
      const releases = releaseSkipped
        ? delivery.evidence.releases
        : planResults.flatMap((entry) => entry.releases);
      const missingPlans = releaseSkipped
        ? []
        : planResults.flatMap((entry) => (entry.missing === null ? [] : [entry.missing]));
      const hadCompleteRelease = delivery.evidence.releases.length > 0;
      const evidence = {
        ...delivery.evidence,
        pullRequests: yield* Effect.forEach(
          scope.requiredPullRequests,
          (url) =>
            resolveRequiredPullRequestMerged(item, sourceThreads, url, forceRefresh).pipe(
              Effect.map((merged) => ({
                url,
                merged:
                  merged ??
                  delivery.evidence.pullRequests.find((pr) => pr.url === url)?.merged ??
                  false,
              })),
            ),
          { concurrency: 2 },
        ),
        releases,
      };
      if (
        delivery.syncedRevision !== undefined &&
        hadCompleteRelease &&
        missingPlans.length === 0 &&
        evidence.releases.length < delivery.evidence.releases.length
      )
        evidence.anomaly =
          "A previously completed deployment no longer covers this delivery. Confirm whether to reopen the issue.";
      const wasExternallyCompleted =
        delivery.syncedRevision !== undefined ||
        (delivery.externalStateCategory === "done" &&
          decideDelivery(
            delivery.issue.provider,
            scope,
            delivery.evidence,
            delivery.externalStateCategory,
            { releaseSkipped },
          ).progress === "delivery_complete");
      if (wasExternallyCompleted && detail.stateCategory !== "done")
        evidence.anomaly =
          "The external issue was reopened. Confirm before resuming automatic completion.";
      const decision = decideDelivery(
        delivery.issue.provider,
        scope,
        evidence,
        detail.stateCategory,
        { releaseSkipped },
      );
      // ONES needs the full transition list only when it is about to close the issue, so that the
      // completed-state choice and the write can be derived from the current workflow.
      if (
        delivery.issue.provider === "meituan" &&
        decision.nextAction === "complete_external" &&
        detail.stateCategory !== "done"
      )
        detail = yield* issues.read({
          ...target,
          includeTransitions: true,
          ...(bypassIssueCache ? { forceRefresh: true } : {}),
        });
      const completedTransitions = detail.transitions.filter(
        (transition) => transition.category === "DONE",
      );
      const state =
        delivery.issue.provider === "github"
          ? "completed"
          : (delivery.completionState ??
            (completedTransitions.length === 1 ? completedTransitions[0]?.value : undefined));
      const missingCompletionState =
        decision.nextAction === "complete_external" &&
        detail.stateCategory !== "done" &&
        (state === undefined ||
          (delivery.issue.provider === "meituan" &&
            !completedTransitions.some((transition) => transition.value === state)));
      const missingPlanIds = missingPlans.map((plan) => plan.planId);
      const missingPlanSyncError =
        missingPlanIds.length > 0 && decision.progress !== "delivery_complete"
          ? missingPlanIds.length === 1
            ? `Could not synchronize delivery: MCM plan #${missingPlanIds[0]} was not found. Check the plan identifier.`
            : `Could not synchronize delivery: MCM plans ${missingPlanIds.map((id) => `#${id}`).join(", ")} were not found. Check the plan identifiers.`
          : null;
      const updated = {
        ...delivery,
        evidence,
        externalState: detail.state,
        externalStateCategory: detail.stateCategory,
        syncError: missingCompletionState
          ? MISSING_COMPLETION_STATE_SYNC_ERROR
          : missingPlanSyncError !== null
            ? missingPlanSyncError
            : decision.nextAction !== "none" && delivery.syncedRevision === undefined
              ? (delivery.syncError ?? null)
              : null,
      };
      if (
        !sameDelivery(updated, delivery) ||
        resolveDeliveryWorkItemStatus(item, updated) !== item.status
      ) {
        delivery = { ...updated, lastSyncedAt: DateTime.formatIso(yield* DateTime.now) };
        item = yield* items.recordDelivery(item.id, item.version, delivery);
        onWritten?.(item);
      }
      if (missingPlans.length > 0 && decision.progress !== "delivery_complete")
        return { kind: "partial_missing_plans", error: missingPlans[0]!.error } as const;
      if (decision.nextAction === "complete_external" && delivery.syncedRevision === undefined) {
        if (detail.stateCategory === "done") {
          item = yield* items.recordDelivery(item.id, item.version, {
            ...delivery,
            syncedRevision: scope.revision,
            syncError: null,
          });
          if (item.delivery) delivery = item.delivery;
          onWritten?.(item);
          return { kind: "synced" } as const;
        }
        if (
          state === undefined ||
          (delivery.issue.provider === "meituan" &&
            !completedTransitions.some((transition) => transition.value === state))
        ) {
          return { kind: "synced" } as const;
        }
        const current = yield* items.get(item.id);
        if (
          current.version !== item.version ||
          current.delivery?.scope.confirmedRevision !== scope.revision
        )
          return { kind: "skipped" } as const;
        yield* issues.setState({ ...target, state });
        const verified = yield* issues.read({
          ...target,
          includeTransitions: false,
          forceRefresh: true,
        });
        if (verified.stateCategory !== "done")
          return yield* new WorkItemError({
            code: "execution",
            message: "The external issue completion could not be confirmed.",
          });
        item = yield* items.recordDelivery(item.id, item.version, {
          ...delivery,
          syncedRevision: scope.revision,
          externalState: verified.state,
          externalStateCategory: verified.stateCategory,
          syncError: null,
        });
        if (item.delivery) delivery = item.delivery;
        onWritten?.(item);
      }
      return { kind: "synced" } as const;
    });

    const SYNC_FAILURE_BASE_BACKOFF_MS = 60_000;
    const SYNC_FAILURE_MAX_BACKOFF_MS = 15 * 60_000;
    const STEADY_SETTLED_POLL_INTERVAL_MS = 15 * 60_000;
    const STEADY_AWAITING_MERGE_POLL_INTERVAL_MS = 5 * 60_000;
    const STEADY_AWAITING_RELEASE_POLL_INTERVAL_MS = 5 * 60_000;
    type SyncFailureBackoff = {
      readonly attempts: number;
      readonly consecutiveTerminalMcmAttempts: number;
      readonly nextAttemptAtMs: number;
      readonly version: number;
    };
    const failureBackoffByItemId = new Map<WorkItemId, SyncFailureBackoff>();
    const steadyPollByItemId = new Map<
      WorkItemId,
      {
        readonly version: number;
        readonly kind: "settled" | "awaiting_merge" | "awaiting_release";
        readonly prKey: string;
        readonly nextPollAtMs: number;
      }
    >();
    let lastDrainedId: WorkItemId | undefined;

    const recordFailureBackoff = Effect.fnUntraced(function* (
      id: WorkItemId,
      initialVersion: number,
      currentVersion: number,
      backoff: SyncFailureBackoff | undefined,
      cause: unknown,
    ) {
      const attempts = backoff?.version === initialVersion ? backoff.attempts + 1 : 1;
      const consecutiveTerminalMcmAttempts = isConfirmableTerminalMcmFailure(cause)
        ? (backoff?.version === initialVersion ? backoff.consecutiveTerminalMcmAttempts : 0) + 1
        : 0;
      // Only a new item version can fix a permanently invalid plan, and an MCM plan that stays
      // missing or forbidden is unlikely to recover on its own, so park this version instead of
      // polling it forever.
      if (
        isNonRetryableForVersion(cause) ||
        consecutiveTerminalMcmAttempts >= MAX_TERMINAL_MCM_FAILURE_ATTEMPTS
      ) {
        failureBackoffByItemId.set(id, {
          attempts,
          consecutiveTerminalMcmAttempts,
          nextAttemptAtMs: Number.POSITIVE_INFINITY,
          version: currentVersion,
        });
        return;
      }
      const delayMs = Math.min(
        SYNC_FAILURE_MAX_BACKOFF_MS,
        SYNC_FAILURE_BASE_BACKOFF_MS * Math.pow(2, attempts - 1),
      );
      failureBackoffByItemId.set(id, {
        attempts,
        consecutiveTerminalMcmAttempts,
        nextAttemptAtMs: (yield* Clock.currentTimeMillis) + delayMs,
        version: currentVersion,
      });
    });

    // Runs inside drainOnce's span to avoid per-item span overhead when checking local PR snapshots.
    const loadMergedPullRequestKey = Effect.fnUntraced(function* (item: WorkItem) {
      const delivery = item.delivery;
      if (delivery === undefined) return "";
      const pullRequests = yield* Effect.forEach(item.sources, (source) =>
        threads.getThreadShell(source.threadId),
      );
      const links = pullRequests.flatMap((thread) => thread?.pullRequests ?? []);
      const keys: string[] = [];
      for (const url of delivery.scope.requiredPullRequests) {
        const mergedInThread = links.some(
          (link) => pullRequestUrlMatchesLink(url, link) && link.snapshot?.state === "merged",
        );
        if (mergedInThread) {
          keys.push("1");
          continue;
        }
        const parsed = sourceControlDefinitions.parseChangeRequestUrl(url);
        if (
          parsed !== null &&
          parsed.definition.kind === "meituan" &&
          Option.isSome(meituanCache)
        ) {
          const cached = yield* cachedMeituanPrMerged(parsed.link);
          keys.push(cached === true ? "1" : "0");
        } else {
          keys.push("0");
        }
      }
      return keys.join("");
    });

    const recordSteadyPoll = Effect.fnUntraced(function* (latest: WorkItem) {
      const delivery = latest.delivery;
      if (delivery === undefined || latest.archived || delivery.reopenRequest !== undefined) {
        return;
      }
      const awaitingCompletionState = delivery.syncError === MISSING_COMPLETION_STATE_SYNC_ERROR;
      if (Boolean(delivery.syncError) && !awaitingCompletionState) {
        return;
      }
      const scope = delivery.scope;
      const now = yield* Clock.currentTimeMillis;
      if (awaitingCompletionState) {
        // Waiting for the user to choose a workflow completion state: check back on the slow
        // settled cadence to catch an external close, while any local edit bumps `version` and
        // wakes the next drain immediately.
        steadyPollByItemId.set(latest.id, {
          version: latest.version,
          kind: "settled",
          prKey: "",
          nextPollAtMs: now + STEADY_SETTLED_POLL_INTERVAL_MS,
        });
        return;
      }
      if (scope.confirmedRevision !== scope.revision) {
        if (scope.requiredPullRequests.length === 0) return;
        steadyPollByItemId.set(latest.id, {
          version: latest.version,
          kind: "awaiting_merge",
          prKey: yield* loadMergedPullRequestKey(latest),
          nextPollAtMs: now + STEADY_AWAITING_MERGE_POLL_INTERVAL_MS,
        });
        return;
      }
      const allPullRequestsMerged = scope.requiredPullRequests.every((url) =>
        delivery.evidence.pullRequests.some((pr) => pullRequestUrlsMatch(pr.url, url) && pr.merged),
      );
      if (
        delivery.syncedRevision === scope.revision ||
        (allPullRequestsMerged && delivery.externalStateCategory === "done") ||
        delivery.evidence.anomaly !== null ||
        scope.requiredPullRequests.length === 0
      ) {
        steadyPollByItemId.set(latest.id, {
          version: latest.version,
          kind: "settled",
          prKey: "",
          nextPollAtMs: now + STEADY_SETTLED_POLL_INTERVAL_MS,
        });
        return;
      }
      if (!allPullRequestsMerged) {
        steadyPollByItemId.set(latest.id, {
          version: latest.version,
          kind: "awaiting_merge",
          prKey: evidencePrKey(delivery),
          nextPollAtMs: now + STEADY_AWAITING_MERGE_POLL_INTERVAL_MS,
        });
      } else {
        steadyPollByItemId.set(latest.id, {
          version: latest.version,
          kind: "awaiting_release",
          prKey: "",
          nextPollAtMs: now + STEADY_AWAITING_RELEASE_POLL_INTERVAL_MS,
        });
      }
    });

    const drainOnce = Effect.fn("DeliverySyncReactor.drain", { attributes: routineSpan })(
      function* (respectSteadyPollInterval: boolean) {
        yield* drainSerial
          .withPermits(1)(
            Effect.gen(function* () {
              const deadline = (yield* Clock.currentTimeMillis) + 30_000;
              const rows = yield* sql<{
                id: WorkItemId;
              }>`SELECT id FROM work_items WHERE json_extract(item_json, '$.delivery') IS NOT NULL AND json_extract(item_json, '$.archived') = 0 ORDER BY id`;
              const activeIds = new Set(rows.map((row) => row.id));
              for (const id of failureBackoffByItemId.keys()) {
                if (!activeIds.has(id)) failureBackoffByItemId.delete(id);
              }
              for (const id of steadyPollByItemId.keys()) {
                if (!activeIds.has(id)) steadyPollByItemId.delete(id);
              }
              const start = rows.findIndex(
                (row) => lastDrainedId === undefined || row.id > lastDrainedId,
              );
              const ordered = start < 0 ? rows : [...rows.slice(start), ...rows.slice(0, start)];
              for (let offset = 0; offset < ordered.length; offset += 2) {
                if ((yield* Clock.currentTimeMillis) >= deadline) break;
                const batch = ordered.slice(offset, offset + 2);
                // Release the manual-refresh lock between batches; never interrupt external writes.
                yield* serial.withPermits(1)(
                  Effect.forEach(
                    batch,
                    ({ id }) =>
                      Effect.gen(function* () {
                        const item = yield* items.get(id);
                        const now = yield* Clock.currentTimeMillis;
                        const backoff = failureBackoffByItemId.get(item.id);
                        if (
                          backoff !== undefined &&
                          backoff.version === item.version &&
                          now < backoff.nextAttemptAtMs
                        ) {
                          return;
                        }
                        failureBackoffByItemId.delete(item.id);
                        if (respectSteadyPollInterval) {
                          const steady = steadyPollByItemId.get(item.id);
                          if (
                            steady !== undefined &&
                            steady.version === item.version &&
                            now < steady.nextPollAtMs
                          ) {
                            if (steady.kind === "settled" || steady.kind === "awaiting_release")
                              return;
                            const currentPrKey = yield* loadMergedPullRequestKey(item);
                            if (currentPrKey === steady.prKey) return;
                          }
                        }
                        steadyPollByItemId.delete(item.id);
                        // Track the latest version this attempt itself wrote. A version beyond it
                        // can only come from a concurrent external edit.
                        const attempt = { item };
                        const outcome: RefreshOutcome = yield* refresh(
                          item,
                          (written) => {
                            attempt.item = written;
                          },
                          { forceRefresh: false },
                        ).pipe(
                          Effect.catch((cause) =>
                            Effect.gen(function* () {
                              yield* Effect.logWarning("delivery.sync-failed", {
                                id: item.id,
                                cause,
                              });
                              const syncError = syncErrorMessage(cause);
                              let current = yield* items.get(WorkItemId.make(item.id));
                              // The user may have fixed the item while this attempt was in flight.
                              // A newer version owns its own state, so never stamp this failure on it
                              // or park it behind the old version's backoff.
                              if (current.version !== attempt.item.version)
                                return { kind: "skipped" as const };
                              if (
                                current.delivery !== undefined &&
                                current.delivery.syncError !== syncError
                              ) {
                                current = yield* items.recordDelivery(current.id, current.version, {
                                  ...current.delivery,
                                  syncError,
                                });
                              }
                              yield* recordFailureBackoff(
                                item.id,
                                item.version,
                                current.version,
                                backoff,
                                cause,
                              );
                              return { kind: "skipped" as const };
                            }),
                          ),
                        );
                        if (outcome.kind === "synced") {
                          yield* recordSteadyPoll(attempt.item);
                        } else if (outcome.kind === "partial_missing_plans") {
                          const current = yield* items.get(WorkItemId.make(item.id));
                          if (current.version === attempt.item.version) {
                            yield* recordFailureBackoff(
                              item.id,
                              item.version,
                              current.version,
                              backoff,
                              outcome.error,
                            );
                          }
                        }
                      }).pipe(Effect.ignoreCause({ log: true })),
                    { concurrency: 2 },
                  ),
                );
                lastDrainedId = batch.at(-1)?.id;
              }
            }),
          )
          .pipe(Effect.ignoreCause({ log: true }));
      },
    );
    const refreshDelivery = Effect.fn("DeliverySyncReactor.refreshDelivery")(
      function* (id: WorkItemId) {
        yield* serial.withPermits(1)(
          Effect.gen(function* () {
            failureBackoffByItemId.delete(id);
            steadyPollByItemId.delete(id);
            const attempt = { item: yield* items.get(id) };
            const outcome: RefreshOutcome = yield* refresh(
              attempt.item,
              (written) => {
                attempt.item = written;
              },
              { forceRefresh: true },
            );
            if (outcome.kind === "synced") {
              yield* recordSteadyPoll(attempt.item);
            }
          }),
        );
        return { item: yield* items.get(id) };
      },
      Effect.mapError((cause) =>
        isWorkItemError(cause)
          ? cause
          : new WorkItemError({
              code: "execution",
              message: "Could not refresh delivery progress.",
              cause,
            }),
      ),
    );
    // Delegates directly to drainOnce so background and explicit drains share one span definition.
    const drain = Effect.fnUntraced(function* () {
      yield* drainOnce(false);
    });
    yield* drainOnce(true).pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.forkScoped);
    return { drain, refresh: refreshDelivery };
  }),
);
