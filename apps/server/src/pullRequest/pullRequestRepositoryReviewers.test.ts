import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  ProjectId,
  RepositoryReviewersUpdateInput,
  SourceControlProviderKind,
  type PullRequestCheck,
  type PullRequestDetail,
  type PullRequestRef,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as SourceControlRepositoryReviewers from "../persistence/SourceControlRepositoryReviewers.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type * as ServerSettingsService from "../serverSettings.ts";
import type { SupportedProject } from "./PullRequestService.ts";
import * as RepoReviewers from "./pullRequestRepositoryReviewers.ts";

const meituan = SourceControlProviderKind.make("meituan");
const projectId = ProjectId.make("project-meituan-1");

const layerStore = SourceControlRepositoryReviewers.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

function makeCheck(
  name: string,
  status: PullRequestCheck["status"],
  extra?: Partial<PullRequestCheck>,
): PullRequestCheck {
  return {
    name,
    status,
    description: null,
    url: null,
    ...extra,
  };
}

function makeProject(overrides?: {
  readonly host?: string;
  readonly repository?: string;
  readonly listRepositoryDefaultReviewers?: SupportedProject["api"]["listRepositoryDefaultReviewers"];
  readonly forgetChangeRequestReads?: SupportedProject["api"]["forgetChangeRequestReads"];
}): SupportedProject {
  const host = overrides?.host ?? "git.sankuai.com";
  const repository = overrides?.repository ?? "team/service";
  const api = {
    kind: meituan,
    capabilities: {
      diff: true,
      comment: true,
      actions: [],
      mergeMethods: [],
      search: false,
      checksAlwaysReport: true,
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: true, listCandidates: true, remove: false },
    },
    ...(overrides?.listRepositoryDefaultReviewers === undefined
      ? {}
      : { listRepositoryDefaultReviewers: overrides.listRepositoryDefaultReviewers }),
    ...(overrides?.forgetChangeRequestReads === undefined
      ? {}
      : { forgetChangeRequestReads: overrides.forgetChangeRequestReads }),
  } as unknown as SupportedProject["api"];

  return {
    cursorKey: `${meituan}:${host}:${repository}`,
    project: {
      id: projectId,
      title: repository,
      workspaceRoot: `/workspace/${repository.replace("/", "-")}`,
      defaultModelSelection: null,
      scripts: [],
      repositoryIdentity: null,
      createdAt: IsoDateTime.make("2026-12-20T09:00:00.000Z"),
      updatedAt: IsoDateTime.make("2026-12-20T09:00:00.000Z"),
    },
    kind: meituan,
    host,
    origin: `https://${host}`,
    remote: `https://${host}/${repository}.git`,
    repositoryKey: repository,
    repository,
    credentialScope: "",
    api,
  };
}

function makeDetail(overrides?: Partial<PullRequestDetail>): PullRequestDetail {
  return {
    provider: meituan,
    capabilities: {
      diff: true,
      comment: true,
      actions: [],
      mergeMethods: [],
      search: false,
      checksAlwaysReport: true,
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: true, listCandidates: true, remove: false },
    },
    viewerPermissions: {
      actions: [],
      comment: true,
      resolve: true,
      verdicts: [],
      requestReviewers: true,
    },
    projectId,
    projectTitle: "team/service",
    workspaceRoot: "/workspace/team-service",
    repository: "team/service",
    number: 42,
    title: "feat: reviewer cache",
    url: "https://git.sankuai.com/projects/team/repos/service/pull-requests/42",
    state: "open",
    isDraft: false,
    additions: 10,
    deletions: 2,
    changedFiles: 3,
    headBranch: "feat/reviewers",
    baseBranch: "main",
    headSha: "sha-1111111",
    mergeability: "mergeable",
    author: { login: "alice", name: "Alice", avatarUrl: null },
    viewer: "alice",
    createdAt: "2026-12-20T09:00:00.000Z",
    updatedAt: "2026-12-20T10:00:00.000Z",
    mergedAt: null,
    closedAt: null,
    mergeCapabilities: { merge: true, squash: true, rebase: false },
    labels: [],
    body: "",
    reviewers: [],
    checks: [makeCheck("Unit Tests", "success"), makeCheck("Build", "success")],
    ...overrides,
  };
}

function makeServerSettings(
  policyOverrides?: Partial<ServerSettings["pullRequestReviewers"]>,
): ServerSettingsService.ServerSettingsService["Service"] {
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    pullRequestReviewers: {
      ...DEFAULT_SERVER_SETTINGS.pullRequestReviewers,
      ...policyOverrides,
    },
  };
  return {
    getSettings: Effect.succeed(settings),
  } as unknown as ServerSettingsService.ServerSettingsService["Service"];
}

describe("pullRequestRepositoryReviewers", () => {
  it("normalizes reviewers and excludes PR author/viewer case-insensitively", () => {
    assert.deepEqual(
      RepoReviewers.normalizeReviewersList(
        [" bob ", "Alice", "CHARLIE", "bob", "", "  "],
        ["alice"],
      ),
      ["bob", "CHARLIE"],
    );
  });

  it("evaluates checks while excluding approval gates and repository ignored checks", () => {
    const passingWithGates: Array<PullRequestCheck> = [
      makeCheck("CI / Build", "success"),
      makeCheck("CI / Unit Tests", "success"),
      makeCheck("RequiredNormalApproversMergeCheck", "pending"),
      makeCheck("RequiredCertificatedApproversMergeCheck", "failure"),
      makeCheck("Approval", "action-required"),
      makeCheck("至少 1 位评审人批准", "pending"),
      makeCheck("Watt 代码质量检测", "failure"),
    ];
    assert.deepEqual(
      RepoReviewers.evaluateChecksForAutoAssign(passingWithGates, ["Watt 代码质量检测"]),
      { ready: true, reason: "passed", effectiveChecksCount: 2 },
    );

    assert.equal(RepoReviewers.evaluateChecksForAutoAssign(passingWithGates, []).reason, "failing");

    assert.equal(
      RepoReviewers.evaluateChecksForAutoAssign(
        [makeCheck("CI / Build", "success"), makeCheck("CI / Lint", "pending")],
        [],
      ).reason,
      "pending",
    );

    assert.equal(
      RepoReviewers.evaluateChecksForAutoAssign(
        [makeCheck("Check availability", "pending", { placeholder: true })],
        [],
      ).reason,
      "unread",
    );

    assert.equal(
      RepoReviewers.evaluateChecksForAutoAssign(
        [makeCheck("RequiredNormalApproversMergeCheck", "pending")],
        [],
      ).reason,
      "no-checks",
    );
  });

  it.effect(
    "returns stale cache immediately (0ms) and deduplicates concurrent background refreshes via singleflight",
    () =>
      Effect.gen(function* () {
        const store =
          yield* SourceControlRepositoryReviewers.SourceControlRepositoryReviewersRepository;
        const gate = yield* Deferred.make<void>();
        let remoteCalls = 0;
        const backgroundEffects: Array<Effect.Effect<void>> = [];
        const notified: Array<unknown> = [];

        // Seed stale auto cache at t=0, then advance clock 25 hours past the 24h TTL.
        yield* store.upsertSyncSuccess({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "team/service",
          autoReviewers: ["old_reviewer", "alice"],
          sourceKind: "repo_default",
          syncedAt: IsoDateTime.make("1970-01-01T00:00:00.000Z"),
          updatedAt: IsoDateTime.make("1970-01-01T00:00:00.000Z"),
        });
        yield* TestClock.adjust("25 hours");

        const project = makeProject({
          listRepositoryDefaultReviewers: () =>
            Effect.gen(function* () {
              remoteCalls += 1;
              yield* Deferred.await(gate);
              return { reviewers: ["new_reviewer", "bob"], sourceKind: "repo_default" as const };
            }),
        });

        const service = yield* RepoReviewers.make({
          store: Option.some(store),
          serverSettings: makeServerSettings({ autoSync: true, autoSyncIntervalHours: 24 }),
          listImportedProjects: () => Effect.succeed([project]),
          requireProject: () => Effect.succeed(project),
          readDetail: () => Effect.succeed(makeDetail()),
          viewerOf: () => Effect.succeed("alice"),
          requestReviewers: () => Effect.void,
          notifyReaders: (scope) => Effect.sync(() => void notified.push(scope)),
          runFork: (effect) => {
            backgroundEffects.push(effect);
          },
        });

        // Three concurrent calls must ALL return the stale cached value immediately before the remote gate opens.
        const [first, second, third] = yield* Effect.all(
          [
            service.resolveDefaultReviewers(project, { excludeLogins: ["alice"] }),
            service.resolveDefaultReviewers(project, { excludeLogins: ["alice"] }),
            service.resolveDefaultReviewers(project, { excludeLogins: ["alice"] }),
          ],
          { concurrency: "unbounded" },
        );
        assert.deepEqual(first.reviewers, ["old_reviewer"]);
        assert.deepEqual(second.reviewers, ["old_reviewer"]);
        assert.deepEqual(third.reviewers, ["old_reviewer"]);
        assert.equal(backgroundEffects.length, 1);

        // Start the queued background refresh AND trigger an explicit sync simultaneously to verify singleflight coalescing.
        const bgFiber = yield* Effect.forkChild(backgroundEffects[0]!);
        yield* Effect.yieldNow;
        assert.equal(remoteCalls, 1);

        const explicitSyncFiber = yield* Effect.forkChild(
          service.syncRepositoryReviewers({
            provider: meituan,
            host: "git.sankuai.com",
            repository: "team/service",
          }),
        );
        yield* Effect.yieldNow;
        assert.equal(remoteCalls, 1);

        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.await(bgFiber);
        yield* Fiber.await(explicitSyncFiber);

        const refreshed = yield* store.get({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "team/service",
        });
        assert.deepEqual(refreshed?.autoReviewers, ["new_reviewer", "bob"]);
        assert.equal(notified.length, 1);
      }).pipe(Effect.provide(layerStore)),
  );

  it.effect(
    "preserves previous auto cache on sync failure, bypasses CLI read cache on explicit sync, merges removed repos, and preserves ignoredChecks on restore",
    () =>
      Effect.gen(function* () {
        const store =
          yield* SourceControlRepositoryReviewers.SourceControlRepositoryReviewersRepository;
        let shouldFail = false;
        let forgotCacheCount = 0;

        const importedA = makeProject({
          repository: "team/alpha",
          forgetChangeRequestReads: () =>
            Effect.sync(() => {
              forgotCacheCount += 1;
            }),
          listRepositoryDefaultReviewers: () =>
            shouldFail
              ? Effect.fail({ detail: "HTTP 503 upstream timeout" } as never)
              : Effect.succeed({ reviewers: ["bob", "carol"], sourceKind: "recent_pr" as const }),
        });
        const importedB = makeProject({
          repository: "team/beta",
          listRepositoryDefaultReviewers: () => Effect.succeed({ reviewers: [], sourceKind: null }),
        });

        // Seed two removed repos: one with manual config (retained), one with only auto cache (omitted).
        yield* store.upsertManualConfig({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "team/removed-manual",
          manualReviewers: ["dave"],
          ignoredChecks: ["Watt 代码质量检测"],
          updatedAt: IsoDateTime.make("2026-12-20T09:00:00.000Z"),
        });
        yield* store.upsertSyncSuccess({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "team/removed-auto-only",
          autoReviewers: ["eve"],
          sourceKind: "repo_default",
          syncedAt: IsoDateTime.make("2026-12-20T09:00:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-20T09:00:00.000Z"),
        });

        const service = yield* RepoReviewers.make({
          store: Option.some(store),
          serverSettings: makeServerSettings(),
          listImportedProjects: () => Effect.succeed([importedA, importedB]),
          requireProject: () => Effect.succeed(importedA),
          readDetail: () => Effect.succeed(makeDetail()),
          viewerOf: () => Effect.succeed("alice"),
          requestReviewers: () => Effect.void,
          notifyReaders: () => Effect.void,
          runFork: () => {},
        });

        const synced = yield* service.syncRepositoryReviewers({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "team/alpha",
        });
        assert.equal(synced.syncedCount, 1);
        assert.equal(synced.failedCount, 0);
        assert.equal(forgotCacheCount, 1);

        // Listed repos: importedA (synced), importedB (not synced), removed-manual (retained), NOT removed-auto-only.
        const listedAfterSync = yield* service.listRepositoryReviewers({ provider: meituan });
        assert.deepEqual(
          listedAfterSync.entries.map((entry) => ({
            repo: entry.repository,
            imported: entry.imported,
            effective: entry.effectiveReviewers,
          })),
          [
            { repo: "team/alpha", imported: true, effective: ["bob", "carol"] },
            { repo: "team/beta", imported: true, effective: [] },
            { repo: "team/removed-manual", imported: false, effective: ["dave"] },
          ],
        );

        // Sync failure preserves last valid autoReviewers and writes lastError.
        shouldFail = true;
        const failed = yield* service.syncRepositoryReviewers({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "team/alpha",
        });
        assert.equal(failed.syncedCount, 0);
        assert.equal(failed.failedCount, 1);
        const listedAfterFailure = yield* service.listRepositoryReviewers({ provider: meituan });
        const alphaEntry = listedAfterFailure.entries.find(
          (entry) => entry.repository === "team/alpha",
        );
        assert.deepEqual(alphaEntry?.autoReviewers, ["bob", "carol"]);
        assert.equal(alphaEntry?.lastError, "HTTP 503 upstream timeout");

        // Set manual override + ignoredChecks, then restore auto-sync (manualReviewers: null) without losing ignoredChecks.
        yield* service.updateRepositoryReviewers({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "team/alpha",
          manualReviewers: ["frank"],
          ignoredChecks: ["Watt 代码质量检测"],
        });
        yield* service.updateRepositoryReviewers({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "team/alpha",
          manualReviewers: null,
        });
        const afterRestore = yield* service.listRepositoryReviewers({ provider: meituan });
        const restoredAlpha = afterRestore.entries.find(
          (entry) => entry.repository === "team/alpha",
        );
        assert.isNull(restoredAlpha?.manualReviewers);
        assert.deepEqual(restoredAlpha?.effectiveReviewers, ["bob", "carol"]);
        assert.deepEqual(restoredAlpha?.ignoredChecks, ["Watt 代码质量检测"]);

        // Delete removed repository record.
        yield* service.deleteRepositoryReviewers({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "team/removed-manual",
        });
        const afterDelete = yield* service.listRepositoryReviewers({ provider: meituan });
        assert.deepEqual(
          afterDelete.entries.map((entry) => entry.repository),
          ["team/alpha", "team/beta"],
        );
      }).pipe(Effect.provide(layerStore)),
  );

  it.effect(
    "auto-assigns default reviewers once per headSha when checks pass (excluding approval gates and ignored checks), and supports one-click assignment",
    () =>
      Effect.gen(function* () {
        const store =
          yield* SourceControlRepositoryReviewers.SourceControlRepositoryReviewersRepository;
        yield* store.upsertSyncSuccess({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "team/service",
          autoReviewers: ["alice", "bob", "carol"],
          sourceKind: "repo_default",
          syncedAt: IsoDateTime.make("2026-12-20T09:00:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-20T09:00:00.000Z"),
        });
        yield* store.upsertManualConfig({
          provider: meituan,
          host: "git.sankuai.com",
          repository: "team/service",
          ignoredChecks: ["Watt 代码质量检测"],
          updatedAt: IsoDateTime.make("2026-12-20T09:00:00.000Z"),
        });

        const assignedCalls: Array<ReadonlyArray<string>> = [];
        let currentDetail = makeDetail({
          checks: [
            makeCheck("CI / Build", "pending"),
            makeCheck("RequiredNormalApproversMergeCheck", "pending"),
            makeCheck("Watt 代码质量检测", "failure"),
          ],
        });

        const project = makeProject();
        const ref: PullRequestRef = {
          projectId,
          host: "git.sankuai.com",
          repository: "team/service",
          number: 42,
        };

        const service = yield* RepoReviewers.make({
          store: Option.some(store),
          serverSettings: makeServerSettings({ autoAssignOnChecksPass: true }),
          listImportedProjects: () => Effect.succeed([project]),
          requireProject: () => Effect.succeed(project),
          readDetail: () => Effect.sync(() => currentDetail),
          viewerOf: () => Effect.succeed("alice"),
          requestReviewers: ({ reviewers }) =>
            Effect.sync(() => {
              assignedCalls.push(reviewers);
            }),
          notifyReaders: () => Effect.void,
          runFork: () => {},
        });

        // While Build is pending: hint reports autoAssignPending=true with author filtered out, and auto-assign does NOT fire.
        const hint = yield* service.defaultReviewersHintForDetail(project, currentDetail);
        assert.deepEqual(hint, {
          reviewers: ["bob", "carol"],
          ignoredChecks: ["Watt 代码质量检测"],
          checksPassing: false,
          autoAssignPending: true,
        });
        assert.isFalse(
          yield* service.maybeAutoAssignDefaultReviewers({ reference: ref, detail: currentDetail }),
        );
        assert.equal(assignedCalls.length, 0);

        // Once Build passes (even though approval gate is pending and Watt check is failing), auto-assign fires once.
        currentDetail = makeDetail({
          headSha: "sha-1111111",
          checks: [
            makeCheck("CI / Build", "success"),
            makeCheck("RequiredNormalApproversMergeCheck", "pending"),
            makeCheck("Watt 代码质量检测", "failure"),
          ],
        });
        assert.isTrue(
          yield* service.maybeAutoAssignDefaultReviewers({ reference: ref, detail: currentDetail }),
        );
        assert.deepEqual(assignedCalls, [["bob", "carol"]]);

        // Second sweep for the exact same headSha is idempotent even if detail.reviewers has not updated yet.
        assert.isFalse(
          yield* service.maybeAutoAssignDefaultReviewers({ reference: ref, detail: currentDetail }),
        );
        assert.equal(assignedCalls.length, 1);

        // Non-author PR is never auto-assigned.
        const othersPr = makeDetail({
          number: 43,
          headSha: "sha-other",
          author: { login: "other_dev", name: null, avatarUrl: null },
          viewer: "alice",
        });
        assert.isFalse(
          yield* service.maybeAutoAssignDefaultReviewers({
            reference: { ...ref, number: 43 },
            detail: othersPr,
          }),
        );

        // One-click assignDefaultReviewers works immediately even while checks are pending on another PR.
        currentDetail = makeDetail({
          number: 44,
          headSha: "sha-manual-click",
          checks: [makeCheck("CI / Build", "pending")],
        });
        const manualResult = yield* service.assignDefaultReviewers({ ...ref, number: 44 });
        assert.deepEqual(manualResult, { assigned: ["bob", "carol"] });
        assert.equal(assignedCalls.length, 2);

        // Persisted headSha prevents duplicate auto-assign after one-click assignment.
        assert.isFalse(
          yield* service.maybeAutoAssignDefaultReviewers({
            reference: { ...ref, number: 44 },
            detail: makeDetail({
              number: 44,
              headSha: "sha-manual-click",
              checks: [makeCheck("CI / Build", "success")],
            }),
          }),
        );
        assert.equal(assignedCalls.length, 2);
      }).pipe(Effect.provide(layerStore)),
  );

  it.effect(
    "skips detail fetches for unconfigured or pending/approved summaries, skips already-reviewed PRs, and validates Meituan manual MIS logins",
    () =>
      Effect.gen(function* () {
        const store =
          yield* SourceControlRepositoryReviewers.SourceControlRepositoryReviewersRepository;
        const github = SourceControlProviderKind.make("github");
        const githubProject: SupportedProject = {
          ...makeProject({
            host: "github.com",
            repository: "acme/web",
          }),
          kind: github,
          api: {
            kind: github,
            capabilities: {
              diff: true,
              comment: true,
              actions: ["merge"],
              mergeMethods: ["merge"],
              search: true,
              reactions: false,
              review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
              reviewers: { request: true, listCandidates: true, remove: true },
            },
          } as unknown as SupportedProject["api"],
        };

        let detailCalls = 0;
        let lastDetailRef: PullRequestRef | undefined;
        const assigned: Array<ReadonlyArray<string>> = [];
        let detailValue = makeDetail({
          provider: github,
          repository: "acme/web",
          headSha: "sha-gh-1",
          checks: [makeCheck("CI", "success")],
          reviewDecision: "review-required",
        });

        const service = yield* RepoReviewers.make({
          store: Option.some(store),
          serverSettings: makeServerSettings({ autoAssignOnChecksPass: true }),
          listImportedProjects: () => Effect.succeed([githubProject]),
          requireProject: () => Effect.succeed(githubProject),
          readDetail: (ref) =>
            Effect.sync(() => {
              detailCalls += 1;
              lastDetailRef = ref;
              return detailValue;
            }),
          viewerOf: () => Effect.succeed("alice"),
          requestReviewers: ({ reviewers }) =>
            Effect.sync(() => {
              assigned.push(reviewers);
            }),
          notifyReaders: () => Effect.void,
          runFork: () => {},
        });

        const ref: PullRequestRef = {
          projectId,
          host: "github.com",
          repository: "acme/web",
          number: 7,
        };
        const baseSummary = {
          provider: github,
          projectId,
          repository: "acme/web",
          number: 7,
          title: "PR",
          url: "https://github.com/acme/web/pull/7",
          author: { login: "alice", name: null, avatarUrl: null },
          state: "open" as const,
          isDraft: false,
          mergeability: "mergeable" as const,
          headBranch: "feat/x",
          headSha: "sha-gh-1",
          baseBranch: "main",
          updatedAt: "2026-12-20T10:00:00.000Z",
          checksState: "passing" as const,
        };

        // 1. Unconfigured GitHub repo: zero detail calls.
        assert.isFalse(
          yield* service.maybeAutoAssignDefaultReviewers({ reference: ref, summary: baseSummary }),
        );
        assert.equal(detailCalls, 0);

        // Configure manual reviewers on GitHub repo.
        yield* service.updateRepositoryReviewers({
          provider: github,
          host: "github.com",
          repository: "acme/web",
          manualReviewers: ["bob"],
        });

        // 2. Pending or failing checks (with no ignored checks): zero detail calls.
        assert.isFalse(
          yield* service.maybeAutoAssignDefaultReviewers({
            reference: ref,
            summary: { ...baseSummary, checksState: "pending" },
          }),
        );
        assert.isFalse(
          yield* service.maybeAutoAssignDefaultReviewers({
            reference: ref,
            summary: { ...baseSummary, checksState: "failing" },
          }),
        );
        assert.equal(detailCalls, 0);

        // 3. Already approved or changes-requested: skipped on summary, detail, and hint.
        assert.isFalse(
          yield* service.maybeAutoAssignDefaultReviewers({
            reference: ref,
            summary: { ...baseSummary, reviewDecision: "approved" },
          }),
        );
        assert.equal(detailCalls, 0);
        const approvedDetail = { ...detailValue, reviewDecision: "approved" as const };
        assert.isUndefined(
          yield* service.defaultReviewersHintForDetail(githubProject, approvedDetail),
        );
        assert.isFalse(
          yield* service.maybeAutoAssignDefaultReviewers({
            reference: ref,
            detail: approvedDetail,
          }),
        );

        // 4. Branch-protected PR with reviewDecision="review-required" & passing checks DOES assign using cached readDetail.
        assert.isTrue(
          yield* service.maybeAutoAssignDefaultReviewers({
            reference: ref,
            summary: { ...baseSummary, reviewDecision: "review-required" },
          }),
        );
        assert.equal(detailCalls, 1);
        assert.isUndefined(lastDetailRef?.allowStale);
        assert.deepEqual(assigned, [["bob"]]);

        // 5. Invalid Meituan MIS login is rejected on save, and schema enforces entry count & length bounds.
        const invalidResult = yield* service
          .updateRepositoryReviewers({
            provider: meituan,
            host: "git.sankuai.com",
            repository: "team/service",
            manualReviewers: ["@zhangsan"],
          })
          .pipe(Effect.result);
        assert.equal(invalidResult._tag, "Failure");

        const decodeUpdate = Schema.decodeUnknownEffect(RepositoryReviewersUpdateInput);
        const tooMany = yield* decodeUpdate({
          provider: "meituan",
          host: "git.sankuai.com",
          repository: "team/service",
          manualReviewers: Array.from({ length: 51 }, (_, index) => `user${index}`),
        }).pipe(Effect.result);
        assert.equal(tooMany._tag, "Failure");
        const tooLong = yield* decodeUpdate({
          provider: "meituan",
          host: "git.sankuai.com",
          repository: "team/service",
          ignoredChecks: ["x".repeat(129)],
        }).pipe(Effect.result);
        assert.equal(tooLong._tag, "Failure");
      }).pipe(Effect.provide(layerStore)),
  );
});
