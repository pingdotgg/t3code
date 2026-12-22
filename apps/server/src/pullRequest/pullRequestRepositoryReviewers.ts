import {
  IsoDateTime,
  PullRequestOperationError,
  type PullRequestAssignDefaultReviewersResult,
  type PullRequestCheck,
  type PullRequestDefaultReviewersHint,
  type PullRequestDetail,
  type PullRequestRef,
  type PullRequestSummary,
  type RepositoryReviewersDeleteInput,
  type RepositoryReviewersEntry,
  type RepositoryReviewersListInput,
  type RepositoryReviewersListResult,
  type RepositoryReviewersSyncInput,
  type RepositoryReviewersSyncResult,
  type RepositoryReviewersUpdateInput,
  type SourceControlProviderKind,
} from "@t3tools/contracts";
import { readMis } from "@t3tools/source-control-meituan/shared/definition";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import type * as SourceControlRepositoryReviewers from "../persistence/SourceControlRepositoryReviewers.ts";
import type * as ServerSettings from "../serverSettings.ts";
import type { PullRequestError, SupportedProject } from "./PullRequestService.ts";

const SYNC_CONCURRENCY = 3;
const HOUR_MS = 3_600_000;

const APPROVAL_GATE_CHECK_PATTERNS: ReadonlyArray<RegExp> = [
  /approver.*mergecheck/iu,
  /required.*approv/iu,
  /codeowner.*approv/iu,
  /^approval$/iu,
  /^review[-_\s]?required$/iu,
  /审批|评审(?:通过|门禁|人数|人要求)|至少.*(?:评审|批准)/u,
];

const UNREAD_CHECK_NAMES = new Set(["check availability"]);

export function normalizeReviewersList(
  reviewers: ReadonlyArray<string>,
  excludeLogins: ReadonlyArray<string | null | undefined> = [],
): Array<string> {
  const excluded = new Set(
    excludeLogins
      .map((login) => login?.trim().toLowerCase() ?? "")
      .filter((login) => login.length > 0),
  );
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const raw of reviewers) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const lowered = trimmed.toLowerCase();
    if (excluded.has(lowered) || seen.has(lowered)) continue;
    seen.add(lowered);
    result.push(trimmed);
  }
  return result;
}

function isApprovalGateCheck(checkName: string): boolean {
  const trimmed = checkName.trim();
  if (trimmed.length === 0) return false;
  return APPROVAL_GATE_CHECK_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function isIgnoredCheck(checkName: string, ignoredChecks: ReadonlyArray<string>): boolean {
  const lowered = checkName.trim().toLowerCase();
  if (lowered.length === 0) return false;
  return ignoredChecks.some((ignored) => ignored.trim().toLowerCase() === lowered);
}

export interface AutoAssignCheckEvaluation {
  readonly ready: boolean;
  readonly reason: "passed" | "unread" | "no-checks" | "pending" | "failing";
  readonly effectiveChecksCount: number;
}

export function evaluateChecksForAutoAssign(
  checks: ReadonlyArray<PullRequestCheck>,
  ignoredChecks: ReadonlyArray<string>,
): AutoAssignCheckEvaluation {
  if (
    checks.some(
      (check) =>
        check.placeholder === true || UNREAD_CHECK_NAMES.has(check.name.trim().toLowerCase()),
    )
  ) {
    return { ready: false, reason: "unread", effectiveChecksCount: 0 };
  }
  const effectiveChecks = checks.filter(
    (check) => !isApprovalGateCheck(check.name) && !isIgnoredCheck(check.name, ignoredChecks),
  );
  if (effectiveChecks.length === 0) {
    return { ready: false, reason: "no-checks", effectiveChecksCount: 0 };
  }
  if (effectiveChecks.some((check) => check.status === "failure" || check.status === "cancelled")) {
    return { ready: false, reason: "failing", effectiveChecksCount: effectiveChecks.length };
  }
  if (
    effectiveChecks.some(
      (check) => check.status === "pending" || check.status === "action-required",
    )
  ) {
    return { ready: false, reason: "pending", effectiveChecksCount: effectiveChecks.length };
  }
  return { ready: true, reason: "passed", effectiveChecksCount: effectiveChecks.length };
}

function repoCompositeKey(input: {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
  readonly repository: string;
}): string {
  return `${input.provider.trim().toLowerCase()}\0${input.host.trim().toLowerCase()}\0${input.repository.trim().toLowerCase()}`;
}

function prCompositeKey(input: {
  readonly provider: SourceControlProviderKind;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}): string {
  return `${repoCompositeKey(input)}\0${input.number}`;
}

function sanitizeSyncError(error: unknown): string {
  if (typeof error === "object" && error !== null && "detail" in error) {
    const detail = (error as { readonly detail?: unknown }).detail;
    if (typeof detail === "string" && detail.trim().length > 0) {
      return detail.trim().slice(0, 300);
    }
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim().slice(0, 300);
  }
  return "Failed to synchronize default reviewers.";
}

function hasSubmittedReviewDecision(
  decision: PullRequestDetail["reviewDecision"] | null | undefined,
): boolean {
  return decision === "approved" || decision === "changes-requested";
}

function effectiveReviewersOf(
  record: Pick<
    SourceControlRepositoryReviewers.SourceControlRepositoryReviewersRecord,
    "manualReviewers" | "autoReviewers"
  >,
): Array<string> {
  return record.manualReviewers !== null && record.manualReviewers.length > 0
    ? [...record.manualReviewers]
    : [...record.autoReviewers];
}

export interface Dependencies {
  readonly store: Option.Option<
    SourceControlRepositoryReviewers.SourceControlRepositoryReviewersRepository["Service"]
  >;
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  readonly listImportedProjects: () => Effect.Effect<
    ReadonlyArray<SupportedProject>,
    PullRequestError
  >;
  readonly requireProject: (
    ref: PullRequestRef,
  ) => Effect.Effect<SupportedProject, PullRequestError>;
  readonly readDetail: (ref: PullRequestRef) => Effect.Effect<PullRequestDetail, PullRequestError>;
  readonly viewerOf: (project: SupportedProject) => Effect.Effect<string | null>;
  readonly requestReviewers: (input: {
    readonly project: SupportedProject;
    readonly reference: PullRequestRef;
    readonly reviewers: ReadonlyArray<string>;
  }) => Effect.Effect<void, PullRequestError>;
  readonly notifyReaders: (scope?: {
    readonly host: string;
    readonly repository: string;
  }) => Effect.Effect<void>;
  readonly runFork: (effect: Effect.Effect<void>) => unknown;
}

interface SyncOutcome {
  readonly ok: boolean;
  readonly autoReviewers: ReadonlyArray<string>;
}

export const make = Effect.fn("pullRequestRepositoryReviewers.make")(function* (
  deps: Dependencies,
) {
  const {
    store,
    serverSettings,
    listImportedProjects,
    requireProject,
    readDetail,
    viewerOf,
    requestReviewers,
    notifyReaders,
    runFork,
  } = deps;
  const syncSemaphore = Semaphore.makeUnsafe(SYNC_CONCURRENCY);
  const inFlightSyncs = new Map<string, Deferred.Deferred<SyncOutcome, never>>();
  const pendingBackgroundSyncs = new Set<string>();
  const autoAssignLocks = yield* KeyedLock.make<string>();

  const requireStore = (operation: string) =>
    Effect.fromOption(store).pipe(
      Effect.mapError(
        (cause) =>
          new PullRequestOperationError({
            operation,
            detail: "Repository reviewer storage is unavailable on this server.",
            cause,
          }),
      ),
    );

  const toStoreError = (operation: string) => (cause: unknown) =>
    new PullRequestOperationError({
      operation,
      detail: "Could not access the local repository reviewer cache.",
      cause,
    });

  const readSettings = serverSettings.getSettings.pipe(
    Effect.map((saved) => saved.pullRequestReviewers),
    Effect.orElseSucceed(() => ({
      autoSync: true,
      autoSyncIntervalHours: 24,
      autoAssignOnChecksPass: true,
    })),
  );

  const nowIso = Effect.map(Clock.currentTimeMillis, (ms) =>
    IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(ms))),
  );

  const syncSingleProject = Effect.fn("pullRequestRepositoryReviewers.syncSingleProject")(
    function* (
      project: SupportedProject,
      options?: { readonly notifyOnSuccess?: boolean; readonly bypassReadCache?: boolean },
    ): Effect.fn.Return<SyncOutcome, never> {
      const repoKey = {
        provider: project.kind,
        host: project.host.trim().toLowerCase(),
        repository: project.repository.trim().toLowerCase(),
      };
      const composite = repoCompositeKey(repoKey);
      const existing = inFlightSyncs.get(composite);
      if (existing !== undefined) {
        return yield* Deferred.await(existing);
      }

      const deferred = Deferred.makeUnsafe<SyncOutcome, never>();
      inFlightSyncs.set(composite, deferred);

      const execute = syncSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const repositoryStore = Option.getOrUndefined(store);
          const fetcher = project.api.listRepositoryDefaultReviewers;
          if (fetcher === undefined) {
            const current =
              repositoryStore === undefined
                ? null
                : yield* repositoryStore.get(repoKey).pipe(Effect.orElseSucceed(() => null));
            return { ok: true, autoReviewers: current?.autoReviewers ?? [] } satisfies SyncOutcome;
          }

          if (options?.bypassReadCache === true && project.api.forgetChangeRequestReads) {
            yield* project.api
              .forgetChangeRequestReads({ repository: project.repository })
              .pipe(Effect.ignore);
          }

          const fetched = yield* fetcher({
            cwd: project.project.workspaceRoot,
            host: project.host,
            repository: project.repository,
          }).pipe(Effect.result);

          const timestamp = yield* nowIso;
          if (fetched._tag === "Success") {
            const reviewers = normalizeReviewersList(fetched.success.reviewers);
            if (repositoryStore !== undefined) {
              yield* repositoryStore
                .upsertSyncSuccess({
                  ...repoKey,
                  autoReviewers: reviewers,
                  sourceKind: fetched.success.sourceKind,
                  syncedAt: timestamp,
                  updatedAt: timestamp,
                })
                .pipe(Effect.ignoreCause({ log: true }));
            }
            if (options?.notifyOnSuccess) {
              yield* notifyReaders({ host: project.host, repository: project.repository }).pipe(
                Effect.ignore,
              );
            }
            return { ok: true, autoReviewers: reviewers } satisfies SyncOutcome;
          }

          const lastError = sanitizeSyncError(fetched.failure);
          if (repositoryStore !== undefined) {
            yield* repositoryStore
              .upsertSyncFailure({
                ...repoKey,
                lastError,
                updatedAt: timestamp,
              })
              .pipe(Effect.ignoreCause({ log: true }));
          }
          const preserved =
            repositoryStore === undefined
              ? null
              : yield* repositoryStore.get(repoKey).pipe(Effect.orElseSucceed(() => null));
          return {
            ok: false,
            autoReviewers: preserved?.autoReviewers ?? [],
          } satisfies SyncOutcome;
        }),
      );

      let outcome: SyncOutcome = { ok: false, autoReviewers: [] };
      return yield* execute.pipe(
        Effect.tap((value) =>
          Effect.sync(() => {
            outcome = value;
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            inFlightSyncs.delete(composite);
          }).pipe(Effect.andThen(Deferred.succeed(deferred, outcome))),
        ),
      );
    },
  );

  const triggerBackgroundRefresh = (project: SupportedProject) => {
    const composite = repoCompositeKey({
      provider: project.kind,
      host: project.host,
      repository: project.repository,
    });
    if (
      inFlightSyncs.has(composite) ||
      pendingBackgroundSyncs.has(composite) ||
      project.api.listRepositoryDefaultReviewers === undefined
    ) {
      return;
    }
    pendingBackgroundSyncs.add(composite);
    runFork(
      syncSingleProject(project, { notifyOnSuccess: true }).pipe(
        Effect.asVoid,
        Effect.ensuring(
          Effect.sync(() => {
            pendingBackgroundSyncs.delete(composite);
          }),
        ),
        Effect.ignoreCause({ log: true }),
      ),
    );
  };

  /**
   * SWR resolution order:
   * 1. Non-empty manual override -> return immediately.
   * 2. Non-empty cached auto reviewers -> return immediately (0ms); if stale & autoSync enabled, trigger singleflight background refresh.
   * 3. Empty cache -> remote fallback when allowed, else optional background warm-up.
   */
  const resolveDefaultReviewers = Effect.fn(
    "pullRequestRepositoryReviewers.resolveDefaultReviewers",
  )(function* (
    project: SupportedProject,
    options?: {
      readonly excludeLogins?: ReadonlyArray<string | null | undefined>;
      readonly allowRemoteFallback?: boolean;
    },
  ) {
    const repoKey = {
      provider: project.kind,
      host: project.host.trim().toLowerCase(),
      repository: project.repository.trim().toLowerCase(),
    };
    const excludeLogins = options?.excludeLogins ?? [];
    const repositoryStore = Option.getOrUndefined(store);
    const [record, policy, nowMs] = yield* Effect.all([
      repositoryStore === undefined
        ? Effect.succeed(null)
        : repositoryStore.get(repoKey).pipe(Effect.orElseSucceed(() => null)),
      readSettings,
      Clock.currentTimeMillis,
    ]);

    const ignoredChecks = record?.ignoredChecks ?? [];

    if (record?.manualReviewers !== null && record !== null && record.manualReviewers.length > 0) {
      return {
        reviewers: normalizeReviewersList(record.manualReviewers, excludeLogins),
        ignoredChecks,
        record,
      };
    }

    if (record !== null && record.autoReviewers.length > 0) {
      const syncedAtMs = record.syncedAt === null ? Number.NaN : Date.parse(record.syncedAt);
      const ttlMs = policy.autoSyncIntervalHours * HOUR_MS;
      const expired = !Number.isFinite(syncedAtMs) || nowMs - syncedAtMs >= ttlMs;
      if (expired && policy.autoSync) {
        triggerBackgroundRefresh(project);
      }
      return {
        reviewers: normalizeReviewersList(record.autoReviewers, excludeLogins),
        ignoredChecks,
        record,
      };
    }

    if (options?.allowRemoteFallback === true && project.api.listRepositoryDefaultReviewers) {
      const synced = yield* syncSingleProject(project);
      return {
        reviewers: normalizeReviewersList(synced.autoReviewers, excludeLogins),
        ignoredChecks,
        record,
      };
    }

    if (
      options?.allowRemoteFallback !== true &&
      policy.autoSync &&
      record?.syncedAt == null &&
      record?.lastError == null &&
      project.api.listRepositoryDefaultReviewers !== undefined
    ) {
      triggerBackgroundRefresh(project);
    }

    return {
      reviewers: [] as Array<string>,
      ignoredChecks,
      record,
    };
  });

  const buildEntries = Effect.fn("pullRequestRepositoryReviewers.buildEntries")(function* (
    providerFilter?: SourceControlProviderKind,
  ): Effect.fn.Return<RepositoryReviewersListResult, PullRequestError> {
    const repositoryStore = yield* requireStore("listRepositoryReviewers");
    const [importedProjects, storedRows] = yield* Effect.all([
      listImportedProjects(),
      repositoryStore
        .list(providerFilter)
        .pipe(Effect.mapError(toStoreError("listRepositoryReviewers"))),
    ]);

    const storedByKey = new Map(storedRows.map((row) => [repoCompositeKey(row), row]));
    const importedKeys = new Set<string>();
    const entries: Array<RepositoryReviewersEntry> = [];

    for (const project of importedProjects) {
      if (providerFilter !== undefined && project.kind !== providerFilter) continue;
      const host = project.host.trim().toLowerCase();
      const repository = project.repository.trim().toLowerCase();
      const composite = repoCompositeKey({ provider: project.kind, host, repository });
      if (importedKeys.has(composite)) continue;
      importedKeys.add(composite);

      const saved = storedByKey.get(composite);
      entries.push({
        provider: project.kind,
        host,
        repository,
        imported: true,
        autoReviewers: saved ? [...saved.autoReviewers] : [],
        sourceKind: saved?.sourceKind ?? null,
        syncedAt: saved?.syncedAt ?? null,
        lastError: saved?.lastError ?? null,
        manualReviewers: saved?.manualReviewers ? [...saved.manualReviewers] : null,
        ignoredChecks: saved ? [...saved.ignoredChecks] : [],
        effectiveReviewers: saved ? effectiveReviewersOf(saved) : [],
        updatedAt: saved?.updatedAt ?? null,
      });
    }

    // Keep historical manual overrides / ignored-check rules for removed projects so users can clean them up.
    for (const saved of storedRows) {
      const composite = repoCompositeKey(saved);
      if (importedKeys.has(composite)) continue;
      if (saved.manualReviewers === null && saved.ignoredChecks.length === 0) continue;
      entries.push({
        provider: saved.provider,
        host: saved.host,
        repository: saved.repository,
        imported: false,
        autoReviewers: [...saved.autoReviewers],
        sourceKind: saved.sourceKind,
        syncedAt: saved.syncedAt,
        lastError: saved.lastError,
        manualReviewers: saved.manualReviewers ? [...saved.manualReviewers] : null,
        ignoredChecks: [...saved.ignoredChecks],
        effectiveReviewers: effectiveReviewersOf(saved),
        updatedAt: saved.updatedAt,
      });
    }

    entries.sort((left, right) => {
      if (left.imported !== right.imported) return left.imported ? -1 : 1;
      const repoCmp = left.repository.localeCompare(right.repository);
      if (repoCmp !== 0) return repoCmp;
      return left.host.localeCompare(right.host);
    });

    return { entries };
  });

  const listRepositoryReviewers = (
    input: RepositoryReviewersListInput,
  ): Effect.Effect<RepositoryReviewersListResult, PullRequestError> => buildEntries(input.provider);

  const syncRepositoryReviewers = Effect.fn(
    "pullRequestRepositoryReviewers.syncRepositoryReviewers",
  )(function* (
    input: RepositoryReviewersSyncInput,
  ): Effect.fn.Return<RepositoryReviewersSyncResult, PullRequestError> {
    yield* requireStore("syncRepositoryReviewers");
    const importedProjects = yield* listImportedProjects();
    const targetHost = input.host?.trim().toLowerCase();
    const targetRepository = input.repository?.trim().toLowerCase();

    const targets = new Map<string, SupportedProject>();
    for (const project of importedProjects) {
      if (input.provider !== undefined && project.kind !== input.provider) continue;
      const host = project.host.trim().toLowerCase();
      const repository = project.repository.trim().toLowerCase();
      if (targetHost !== undefined && host !== targetHost) continue;
      if (targetRepository !== undefined && repository !== targetRepository) continue;
      const composite = repoCompositeKey({ provider: project.kind, host, repository });
      if (!targets.has(composite)) targets.set(composite, project);
    }

    const outcomes = yield* Effect.forEach(
      [...targets.values()],
      (project) => syncSingleProject(project, { bypassReadCache: true }),
      { concurrency: "unbounded" },
    );

    const syncedCount = outcomes.filter((result) => result.ok).length;
    const failedCount = outcomes.length - syncedCount;
    if (syncedCount > 0) {
      yield* notifyReaders().pipe(Effect.ignore);
    }
    return {
      syncedCount,
      failedCount,
    };
  });

  const updateRepositoryReviewers = Effect.fn(
    "pullRequestRepositoryReviewers.updateRepositoryReviewers",
  )(function* (input: RepositoryReviewersUpdateInput): Effect.fn.Return<void, PullRequestError> {
    const repositoryStore = yield* requireStore("updateRepositoryReviewers");
    if (
      input.provider === "meituan" &&
      input.manualReviewers !== undefined &&
      input.manualReviewers !== null
    ) {
      const invalid = input.manualReviewers.find((login) => readMis({ mis: login }) === "");
      if (invalid !== undefined) {
        return yield* new PullRequestOperationError({
          operation: "updateRepositoryReviewers",
          detail: `Invalid Meituan MIS login: ${invalid}`,
        });
      }
    }
    const timestamp = yield* nowIso;
    yield* repositoryStore
      .upsertManualConfig({
        provider: input.provider,
        host: input.host,
        repository: input.repository,
        ...(input.manualReviewers !== undefined ? { manualReviewers: input.manualReviewers } : {}),
        ...(input.ignoredChecks !== undefined ? { ignoredChecks: input.ignoredChecks } : {}),
        updatedAt: timestamp,
      })
      .pipe(Effect.mapError(toStoreError("updateRepositoryReviewers")));
    yield* notifyReaders({ host: input.host, repository: input.repository }).pipe(Effect.ignore);
  });

  const deleteRepositoryReviewers = Effect.fn(
    "pullRequestRepositoryReviewers.deleteRepositoryReviewers",
  )(function* (input: RepositoryReviewersDeleteInput): Effect.fn.Return<void, PullRequestError> {
    const repositoryStore = yield* requireStore("deleteRepositoryReviewers");
    yield* repositoryStore
      .remove({
        provider: input.provider,
        host: input.host,
        repository: input.repository,
      })
      .pipe(Effect.mapError(toStoreError("deleteRepositoryReviewers")));
    yield* notifyReaders({ host: input.host, repository: input.repository }).pipe(Effect.ignore);
  });

  const defaultReviewersHintForDetail = Effect.fn(
    "pullRequestRepositoryReviewers.defaultReviewersHintForDetail",
  )(function* (
    project: SupportedProject,
    detail: Pick<
      PullRequestDetail,
      | "state"
      | "isDraft"
      | "mergeability"
      | "rebaseRequired"
      | "author"
      | "viewer"
      | "reviewers"
      | "reviewDecision"
      | "checks"
      | "capabilities"
      | "viewerPermissions"
    >,
  ): Effect.fn.Return<PullRequestDefaultReviewersHint | undefined, never> {
    if (
      detail.state !== "open" ||
      detail.reviewers.length > 0 ||
      hasSubmittedReviewDecision(detail.reviewDecision) ||
      !detail.capabilities.reviewers.request
    ) {
      return undefined;
    }
    const [resolved, policy] = yield* Effect.all([
      resolveDefaultReviewers(project, {
        excludeLogins: [detail.author?.login, detail.viewer],
        allowRemoteFallback: false,
      }),
      readSettings,
    ]);
    const checkEval = evaluateChecksForAutoAssign(detail.checks, resolved.ignoredChecks);
    const isOwnPullRequest =
      detail.author?.login !== undefined &&
      detail.viewer !== undefined &&
      detail.author.login.trim().toLowerCase() === detail.viewer.trim().toLowerCase();
    const hasDefaultReviewerSource =
      resolved.reviewers.length > 0 ||
      (project.api.listRepositoryDefaultReviewers !== undefined &&
        resolved.record?.syncedAt == null);
    const autoAssignPending =
      policy.autoAssignOnChecksPass &&
      hasDefaultReviewerSource &&
      isOwnPullRequest &&
      !detail.isDraft &&
      detail.mergeability !== "conflicting" &&
      detail.rebaseRequired !== true &&
      detail.viewerPermissions.requestReviewers &&
      !checkEval.ready;
    if (!autoAssignPending && resolved.reviewers.length === 0) {
      return undefined;
    }
    return {
      reviewers: resolved.reviewers,
      ignoredChecks: [...resolved.ignoredChecks],
      checksPassing: checkEval.ready,
      autoAssignPending,
    };
  });

  const assignDefaultReviewers = Effect.fn("pullRequestRepositoryReviewers.assignDefaultReviewers")(
    function* (
      reference: PullRequestRef,
    ): Effect.fn.Return<PullRequestAssignDefaultReviewersResult, PullRequestError> {
      const project = yield* requireProject(reference);
      const detail = yield* readDetail({ ...reference, allowStale: false });
      if (detail.state !== "open") {
        return yield* new PullRequestOperationError({
          operation: "assignDefaultReviewers",
          detail: "Default reviewers can only be assigned to an open pull request.",
        });
      }
      const existingLogins = detail.reviewers.map((reviewer) => reviewer.login);
      const resolved = yield* resolveDefaultReviewers(project, {
        excludeLogins: [detail.author?.login, ...existingLogins],
        allowRemoteFallback: true,
      });
      if (resolved.reviewers.length === 0) {
        return {
          assigned: [],
          skippedReason:
            existingLogins.length > 0
              ? ("already-assigned" as const)
              : ("no-default-reviewers" as const),
        };
      }

      yield* requestReviewers({ project, reference, reviewers: resolved.reviewers });
      const repositoryStore = Option.getOrUndefined(store);
      if (repositoryStore !== undefined) {
        const assignedAt = yield* nowIso;
        yield* repositoryStore
          .recordAutoAssignment({
            provider: project.kind,
            host: project.host,
            repository: project.repository,
            number: detail.number,
            headSha: detail.headSha ?? "no-sha",
            assignedReviewers: resolved.reviewers,
            assignedAt,
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }
      return { assigned: resolved.reviewers };
    },
  );

  const maybeAutoAssignDefaultReviewers = Effect.fn(
    "pullRequestRepositoryReviewers.maybeAutoAssignDefaultReviewers",
  )(function* (input: {
    readonly reference: PullRequestRef;
    readonly detail?: PullRequestDetail;
    readonly summary?: PullRequestSummary;
  }): Effect.fn.Return<boolean, never> {
    const policy = yield* readSettings;
    if (!policy.autoAssignOnChecksPass) return false;

    // Fast path from summary before doing any detail fetch.
    if (input.detail === undefined && input.summary !== undefined) {
      if (
        input.summary.state !== "open" ||
        input.summary.isDraft === true ||
        input.summary.mergeability === "conflicting" ||
        input.summary.rebaseRequired === true ||
        hasSubmittedReviewDecision(input.summary.reviewDecision)
      ) {
        return false;
      }
    }

    const projectOption = yield* requireProject(input.reference).pipe(Effect.option);
    if (Option.isNone(projectOption)) return false;
    const project = projectOption.value;
    if (!project.api.capabilities.reviewers.request) return false;

    const lockKey = prCompositeKey({
      provider: project.kind,
      host: project.host,
      repository: project.repository,
      number: input.reference.number,
    });

    return yield* autoAssignLocks.withLock(
      lockKey,
      Effect.gen(function* () {
        const repositoryStore = Option.getOrUndefined(store);
        let preResolved: Effect.Success<ReturnType<typeof resolveDefaultReviewers>> | undefined;

        // Check persisted dedup, ownership, local reviewer config, and summary check status
        // before doing any full detail fetch.
        if (input.detail === undefined && input.summary !== undefined) {
          if (repositoryStore !== undefined && input.summary.headSha) {
            const existing = yield* repositoryStore
              .getAutoAssignment({
                provider: project.kind,
                host: project.host,
                repository: project.repository,
                number: input.reference.number,
              })
              .pipe(Effect.orElseSucceed(() => null));
            if (existing !== null && existing.headSha === input.summary.headSha) {
              return false;
            }
          }
          const viewer = yield* viewerOf(project);
          const authorLogin = input.summary.author?.login;
          if (
            !viewer ||
            !authorLogin ||
            viewer.trim().toLowerCase() !== authorLogin.trim().toLowerCase()
          ) {
            return false;
          }
          preResolved = yield* resolveDefaultReviewers(project, {
            excludeLogins: [authorLogin, viewer],
            allowRemoteFallback: false,
          });
          const hasDefaultSource =
            preResolved.reviewers.length > 0 ||
            (project.api.listRepositoryDefaultReviewers !== undefined &&
              preResolved.record?.syncedAt == null &&
              preResolved.record?.lastError == null);
          if (!hasDefaultSource) {
            return false;
          }
          if (
            input.summary.checksState === "pending" ||
            (input.summary.checksState === "failing" && preResolved.ignoredChecks.length === 0)
          ) {
            return false;
          }
        }

        const detail =
          input.detail ??
          (yield* readDetail(input.reference).pipe(Effect.orElseSucceed(() => null)));
        if (detail === null) return false;
        if (
          detail.state !== "open" ||
          detail.isDraft ||
          detail.mergeability === "conflicting" ||
          detail.rebaseRequired === true ||
          detail.reviewers.length > 0 ||
          hasSubmittedReviewDecision(detail.reviewDecision) ||
          !detail.capabilities.reviewers.request ||
          !detail.viewerPermissions.requestReviewers
        ) {
          return false;
        }

        const viewer = detail.viewer ?? (yield* viewerOf(project));
        const authorLogin = detail.author?.login;
        if (
          !viewer ||
          !authorLogin ||
          viewer.trim().toLowerCase() !== authorLogin.trim().toLowerCase()
        ) {
          return false;
        }

        const headShaKey = detail.headSha ?? "no-sha";
        if (repositoryStore !== undefined) {
          const existing = yield* repositoryStore
            .getAutoAssignment({
              provider: project.kind,
              host: project.host,
              repository: project.repository,
              number: detail.number,
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (existing !== null && existing.headSha === headShaKey) {
            return false;
          }
        }

        const resolved =
          preResolved ??
          (yield* resolveDefaultReviewers(project, {
            excludeLogins: [authorLogin, viewer],
            allowRemoteFallback: false,
          }));
        const checkEval = evaluateChecksForAutoAssign(detail.checks, resolved.ignoredChecks);
        if (!checkEval.ready) return false;

        const finalReviewers =
          resolved.reviewers.length > 0
            ? resolved.reviewers
            : (yield* resolveDefaultReviewers(project, {
                excludeLogins: [authorLogin, viewer],
                allowRemoteFallback: true,
              })).reviewers;
        if (finalReviewers.length === 0) return false;

        const assigned = yield* requestReviewers({
          project,
          reference: input.reference,
          reviewers: finalReviewers,
        }).pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("auto-assign default reviewers failed", {
              repository: project.repository,
              number: detail.number,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        if (!assigned) return false;

        if (repositoryStore !== undefined) {
          const assignedAt = yield* nowIso;
          yield* repositoryStore
            .recordAutoAssignment({
              provider: project.kind,
              host: project.host,
              repository: project.repository,
              number: detail.number,
              headSha: headShaKey,
              assignedReviewers: finalReviewers,
              assignedAt,
            })
            .pipe(Effect.ignoreCause({ log: true }));
        }
        return true;
      }),
    );
  });

  return {
    listRepositoryReviewers,
    syncRepositoryReviewers,
    updateRepositoryReviewers,
    deleteRepositoryReviewers,
    resolveDefaultReviewers,
    defaultReviewersHintForDetail,
    assignDefaultReviewers,
    maybeAutoAssignDefaultReviewers,
  };
});
