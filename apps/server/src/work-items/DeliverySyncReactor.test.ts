import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  WorkItemId,
  WorkItem,
  type RequirementIssueDetail,
  type IssueProvider,
  WorkItemError,
  RequirementIssueError,
  ThreadId,
  DEFAULT_SERVER_SETTINGS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Issues from "../sourceControl/IssueService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as WorkItems from "./WorkItemService.ts";
import * as Mcm from "./McmReleaseService.ts";
import * as DeliverySync from "./DeliverySyncReactor.ts";
import * as Settings from "../serverSettings.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
const encodeItemJson = Schema.encodeEffect(Schema.fromJsonString(WorkItem));
const isWorkItemError = Schema.is(WorkItemError);

function setup(
  provider: IssueProvider,
  mergedCount?: number,
  invalidCompletion = false,
  setting: "meituanIntegrationEnabled" | "meituanRequirementsEnabled" = "meituanIntegrationEnabled",
) {
  const sourceId = ThreadId.make("source");
  const prs = ["https://github.com/acme/app/pull/1", "https://github.com/acme/app/pull/2"];
  let currentMergedCount = mergedCount;
  let published = 0;
  let item: WorkItem = {
    id: WorkItemId.make("delivery-1"),
    projectId: ProjectId.make("project-1"),
    title: "Deliver feature",
    description: "",
    constraints: [],
    acceptanceCriteria: [],
    specRevision: 1,
    version: 1,
    status: "todo",
    priority: "P2",
    archived: false,
    sources: [{ threadId: sourceId, title: "Source" }],
    executions: [],
    submission: null,
    acceptedAt: null,
    createdAt: "2026-11-13T00:00:00.000Z",
    updatedAt: "2026-11-13T00:00:00.000Z",
    delivery: {
      issue: {
        provider,
        repository: provider === "github" ? "acme/app" : "123",
        id: "1",
        url:
          provider === "github"
            ? "https://github.com/acme/app/issues/1"
            : "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/1",
      },
      scope: {
        revision: 1,
        confirmedRevision: 1,
        requiredPullRequests: mergedCount === undefined ? [] : prs,
        changedServices:
          provider === "meituan"
            ? [
                { appkey: "acme.api", target: "prod", revision: prs[0]! },
                { appkey: "acme.worker", target: "prod", revision: prs[1]! },
              ]
            : [],
      },
      evidence: {
        pullRequests: [],
        releases: [],
        planIds: provider === "meituan" ? ["123"] : [],
        anomaly: null,
      },
      completionState: invalidCompletion ? "open" : "completed",
    },
  };
  let closed = 0;
  let reads = 0;
  const readTransitions: boolean[] = [];
  let mcmReads = 0;
  let mcmFailure: Mcm.McmReleaseError["reason"] | undefined;
  let failWrite = false;
  let enabled = true;
  let onGetHandler: ((id: WorkItemId) => Effect.Effect<void>) | undefined;
  let onReadHandler: (() => Effect.Effect<void>) | undefined;
  let onMcmReadHandler: (() => Effect.Effect<void>) | undefined;
  let onRecordHandler: ((item: WorkItem) => Effect.Effect<void>) | undefined;
  let detail: RequirementIssueDetail = {
    id: "1",
    url: item.delivery!.issue.url,
    title: item.title,
    state: "open",
    stateCategory: "todo",
    type: "issue",
    assignees: [],
    priority: "",
    updatedAt: "",
    body: "",
    bodyFormat: "markdown",
    transitions: [{ value: "completed", label: "Complete", category: "DONE" }],
  };
  const deps = Layer.unwrap(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return Layer.mergeAll(
        Layer.mock(Settings.ServerSettingsService)({
          getSettings: Effect.sync(() => ({
            ...DEFAULT_SERVER_SETTINGS,
            meituanIntegrationEnabled: true,
            [setting]: enabled,
          })),
        }),
        Layer.mock(Threads.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({
              ...liveThreadShell(sourceId),
              pullRequests: prs.map((url, index) => ({
                host: "github.com",
                repository: "acme/app",
                number: index + 1,
                url,
                source: "agent" as const,
                linkedAt: item.createdAt,
                stack: null,
                snapshot: {
                  state:
                    index < (currentMergedCount ?? 0) ? ("merged" as const) : ("open" as const),
                  title: "Feature",
                  headBranch: "feature",
                  baseBranch: "main",
                  isDraft: false,
                  updatedAt: null,
                  syncedAt: item.updatedAt,
                },
              })),
            }),
        }),
        Layer.mock(Issues.IssueService)({
          read: (input) =>
            Effect.sync(() => {
              reads++;
              readTransitions.push(input.includeTransitions ?? true);
              return detail;
            }).pipe(Effect.tap(() => (onReadHandler ? onReadHandler() : Effect.void))),
          setState: () =>
            failWrite
              ? Effect.fail(
                  new RequirementIssueError({ operation: "setState", reason: "unavailable" }),
                )
              : Effect.sync(() => {
                  closed++;
                  detail = { ...detail, state: "closed", stateCategory: "done" };
                  return detail;
                }),
        }),
        Layer.mock(Mcm.McmReleaseService)({
          read: () =>
            Effect.gen(function* () {
              mcmReads++;
              if (onMcmReadHandler) yield* onMcmReadHandler();
              if (mcmFailure !== undefined) {
                return yield* new Mcm.McmReleaseError({
                  reason: mcmFailure,
                  cause: new Error("MCM plan unavailable"),
                });
              }
              return (item.delivery?.scope.changedServices ?? [])
                .slice(0, published)
                .map((service) => ({ ...service, planId: "123", completed: true }));
            }),
        }),
        Layer.mock(WorkItems.WorkItemService)({
          get: (id) =>
            onGetHandler ? onGetHandler(id).pipe(Effect.as(item)) : Effect.succeed(item),
          mutate: () => Effect.succeed({ item, replayed: false }),
          recordDelivery: (_id, version, delivery) =>
            Effect.gen(function* () {
              if (version !== item.version)
                return yield* new WorkItemError({ code: "conflict", message: "Changed" });
              item = { ...item, delivery, version: item.version + 1 };
              const json = yield* encodeItemJson(item);
              yield* sql`UPDATE work_items SET item_json = ${json} WHERE id = ${item.id}`;
              if (onRecordHandler) yield* onRecordHandler(item);
              return item;
            }).pipe(
              Effect.mapError((cause) =>
                isWorkItemError(cause)
                  ? cause
                  : new WorkItemError({
                      code: "persistence",
                      message: "Fixture persistence failed",
                      cause,
                    }),
              ),
            ),
        }),
      );
    }),
  );
  return {
    layer: DeliverySync.layer.pipe(Layer.provide(deps), Layer.provideMerge(Sqlite.layerMemory)),
    item: () => item,
    detail: () => detail,
    closed: () => closed,
    reads: () => reads,
    readTransitions: () => readTransitions,
    mcmReads: () => mcmReads,
    failMcm: (reason: Mcm.McmReleaseError["reason"]) => {
      mcmFailure = reason;
    },
    recoverMcm: () => {
      mcmFailure = undefined;
    },
    edit: () =>
      Effect.gen(function* () {
        item = { ...item, title: "Changed title", version: item.version + 1 };
        const sql = yield* SqlClient.SqlClient;
        const json = yield* encodeItemJson(item);
        yield* sql`UPDATE work_items SET item_json = ${json} WHERE id = ${item.id}`;
      }),
    enableMeituan: (value: boolean) => {
      enabled = value;
    },
    publish: (count: number) => {
      published = count;
    },
    failWrite: (value = true) => {
      failWrite = value;
    },
    reopen: () => {
      detail = { ...detail, state: "open", stateCategory: "todo" };
    },
    setMergedCount: (count: number) => {
      currentMergedCount = count;
    },
    onGet: (handler: (id: WorkItemId) => Effect.Effect<void>) => {
      onGetHandler = handler;
    },
    onRead: (handler: () => Effect.Effect<void>) => {
      onReadHandler = handler;
    },
    onMcmRead: (handler: () => Effect.Effect<void>) => {
      onMcmReadHandler = handler;
    },
    onRecord: (handler: (updated: WorkItem) => Effect.Effect<void>) => {
      onRecordHandler = handler;
    },
  };
}

function backlog(read: (id: string) => Effect.Effect<void, RequirementIssueError>) {
  const base = setup("github");
  const items = new Map<WorkItemId, WorkItem>();
  const deps = Layer.unwrap(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return Layer.mergeAll(
        Layer.mock(Settings.ServerSettingsService)({
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        }),
        Layer.mock(Threads.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
        }),
        Layer.mock(Mcm.McmReleaseService)({}),
        Layer.mock(Issues.IssueService)({
          read: ({ id }) => read(id).pipe(Effect.as(base.detail())),
        }),
        Layer.mock(WorkItems.WorkItemService)({
          get: (id) => Effect.sync(() => items.get(id)!),
          recordDelivery: (id, version, delivery) =>
            Effect.gen(function* () {
              const current = items.get(id)!;
              if (current.version !== version)
                return yield* new WorkItemError({ code: "conflict", message: "Changed" });
              const updated = { ...current, version: version + 1, delivery };
              const json = yield* encodeItemJson(updated);
              yield* sql`UPDATE work_items SET item_json = ${json} WHERE id = ${id}`;
              items.set(id, updated);
              return updated;
            }).pipe(Effect.orDie),
        }),
      );
    }),
  );
  return {
    layer: DeliverySync.layer.pipe(Layer.provide(deps), Layer.provideMerge(Sqlite.layerMemory)),
    seed: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (let index = 1; index <= 5; index++) {
        const id = WorkItemId.make(String(index));
        const item = {
          ...base.item(),
          id,
          delivery: {
            ...base.item().delivery!,
            issue: {
              ...base.item().delivery!.issue,
              id,
              url: `https://github.com/acme/app/issues/${id}`,
            },
          },
        };
        items.set(id, item);
        const json = yield* encodeItemJson(item);
        yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      }
    }),
  };
}

it.effect("yields between delivery batches without interrupting them, then resumes fairly", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<string>();
    const release = yield* Deferred.make<void>();
    const reads: string[] = [];
    const test = backlog((id) =>
      Effect.gen(function* () {
        reads.push(id);
        yield* Queue.offer(started, id);
        if (id === "1" || id === "2") yield* Deferred.await(release);
        if (id === "1")
          return yield* new RequirementIssueError({ operation: "read", reason: "unavailable" });
      }),
    );
    yield* Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* sync.drain();
      yield* TestClock.adjust("0 seconds");
      yield* test.seed;
      const drain = yield* sync.drain().pipe(Effect.forkChild);
      expect(yield* Queue.take(started)).toBe("1");
      expect(yield* Queue.take(started)).toBe("2");
      yield* TestClock.adjust("31 seconds");
      expect(reads).toEqual(["1", "2"]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(drain);
      expect(reads).toEqual(["1", "2"]);

      yield* sync.drain();
      expect(reads).toEqual(["1", "2", "3", "4", "5", "2"]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM work_items WHERE id = '2'`;
      yield* sync.drain();
      expect(reads.slice(6)).toEqual(["3", "4", "5"]);
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped),
);

it.effect("allows manual delivery refresh before the rest of a slow backlog", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<string>();
    const release = yield* Deferred.make<void>();
    const reads: string[] = [];
    const test = backlog((id) =>
      Effect.gen(function* () {
        reads.push(id);
        yield* Queue.offer(started, id);
        if (id === "1" || id === "2") yield* Deferred.await(release);
      }),
    );
    yield* Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* sync.drain();
      yield* TestClock.adjust("0 seconds");
      yield* test.seed;
      const drain = yield* sync.drain().pipe(Effect.forkChild);
      yield* Queue.take(started);
      yield* Queue.take(started);
      const manual = yield* sync.refresh(WorkItemId.make("5")).pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(manual);
      yield* Fiber.join(drain);
      expect(reads.slice(0, 3)).toEqual(["1", "2", "5"]);
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped),
);

it.effect("keeps backoff for failures beyond a drain's time budget", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<string>();
    const release = yield* Deferred.make<void>();
    const reads: string[] = [];
    let hold = false;
    const test = backlog((id) =>
      Effect.gen(function* () {
        reads.push(id);
        if (hold && (id === "1" || id === "2")) {
          yield* Queue.offer(started, id);
          yield* Deferred.await(release);
        }
        if (id === "5")
          return yield* new RequirementIssueError({ operation: "read", reason: "unavailable" });
      }),
    );
    yield* Effect.gen(function* () {
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* sync.drain();
      yield* TestClock.adjust("0 seconds");
      yield* test.seed;
      yield* sync.drain();
      expect(reads).toEqual(["1", "2", "3", "4", "5"]);
      hold = true;
      const drain = yield* sync.drain().pipe(Effect.forkChild);
      yield* Queue.take(started);
      yield* Queue.take(started);
      yield* TestClock.adjust("31 seconds");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(drain);
      yield* sync.drain();
      expect(reads.filter((id) => id === "5")).toHaveLength(1);
    }).pipe(Effect.provide(test.layer));
  }).pipe(Effect.scoped),
);

it.effect("does not complete an empty scope, including after repeated synchronization", () => {
  const test = setup("github");
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    yield* sync.drain();
    yield* sync.drain();
    expect(test.closed()).toBe(0);
    expect(test.item().delivery?.syncedRevision).toBeUndefined();
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "closes GitHub once only when all necessary PRs merged and respects a manual reopen",
  () => {
    const test = setup("github", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      yield* sync.drain();
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncedRevision).toBe(1);
      yield* sync.drain();
      const stableVersion = test.item().version;
      yield* sync.drain();
      expect(test.item().version).toBe(stableVersion);
      test.reopen();
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.evidence.anomaly).toContain("reopened");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("retains a repeated external write failure without duplicate history", () => {
  const test = setup("github", 2);
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    const sync = yield* DeliverySync.DeliverySyncReactor;
    test.failWrite();
    yield* sync.drain();
    const version = test.item().version;
    expect(test.item().delivery?.syncError).toBe(
      "Could not synchronize delivery: issue setState (unavailable). Could not access issues on this environment. Check the connection or try again.",
    );
    yield* sync.drain();
    expect(test.item().version).toBe(version);
    expect(test.closed()).toBe(0);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect.each(["meituanIntegrationEnabled", "meituanRequirementsEnabled"] as const)(
  "requires %s and all service releases before completing ONES and flags release reversal",
  (setting) => {
    const test = setup("meituan", 2, false, setting);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.enableMeituan(false);
      test.publish(2);
      const pausedVersion = test.item().version;
      yield* sync.drain();
      expect(test.item().version).toBe(pausedVersion);
      expect(test.closed()).toBe(0);
      test.enableMeituan(true);
      test.publish(1);
      yield* sync.drain();
      expect(test.closed()).toBe(0);
      test.publish(2);
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      test.publish(0);
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.evidence.anomaly).toContain("no longer covers");
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "does not write a non-completed workflow state or repeat an unchanged configuration error",
  () => {
    const test = setup("meituan", 2, true);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.publish(2);
      yield* sync.drain();
      expect(test.closed()).toBe(0);
      expect(test.item().delivery?.syncError).toContain("completed state");
      const version = test.item().version;
      yield* sync.drain();
      expect(test.item().version).toBe(version);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "backs off repeated sync failures during drain and allows manual refresh to bypass",
  () => {
    const test = setup("github", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failWrite(true);

      yield* sync.drain();
      expect(test.reads()).toBe(1);

      // Within the 1-minute failure backoff window, drain skips without calling issues.read again.
      yield* sync.drain();
      expect(test.reads()).toBe(1);

      // After the backoff expires, drain probes again (and doubles the backoff on failure).
      yield* TestClock.adjust("60 seconds");
      yield* sync.drain();
      expect(test.reads()).toBe(2);

      // Within the 2-minute backoff window, drain still skips.
      yield* TestClock.adjust("60 seconds");
      yield* sync.drain();
      expect(test.reads()).toBe(2);

      yield* test.edit();
      yield* sync.drain();
      expect(test.reads()).toBe(3);
      yield* TestClock.adjust("60 seconds");
      yield* sync.drain();
      expect(test.reads()).toBe(4);

      // Explicit manual refresh bypasses backoff and clears it on success.
      test.failWrite(false);
      yield* sync.refresh(item.id);
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncedRevision).toBe(1);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "stops polling a locally invalid MCM plan until the item version changes or refresh is requested",
  () => {
    const reason = "invalid-plan" as const;
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failMcm(reason);

      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);
      expect(test.item().delivery?.syncError).toBeTruthy();

      // The same item version cannot fix a permanently invalid plan, so stop polling it.
      yield* TestClock.adjust("1 hour");
      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);

      // Editing the item bumps its version, which makes the parked backoff stale.
      yield* test.edit();
      yield* sync.drain();
      expect(test.mcmReads()).toBe(2);

      // Explicit refresh clears the parked backoff; a repaired plan converges again.
      test.recoverMcm();
      test.publish(2);
      yield* sync.refresh(test.item().id);
      expect(test.mcmReads()).toBe(3);
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncError).toBeNull();
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "retries a remote MCM not-found on the bounded backoff instead of parking the version",
  () => {
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failMcm("not-found");

      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);
      expect(test.item().delivery?.syncError).toBeTruthy();

      // A remote "not found" may be a transient lookup or a missing dependency, so the same item
      // version probes again once the one-minute backoff elapses instead of parking forever.
      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);
      yield* TestClock.adjust("60 seconds");
      yield* sync.drain();
      expect(test.mcmReads()).toBe(2);

      // Recovery needs no edit or refresh.
      test.recoverMcm();
      test.publish(2);
      yield* TestClock.adjust("2 minutes");
      yield* sync.drain();
      expect(test.mcmReads()).toBeGreaterThanOrEqual(3);
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncError).toBeNull();
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "retries a disabled MCM integration after the normal backoff instead of parking that version",
  () => {
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failMcm("disabled");

      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);
      expect(test.item().delivery?.syncError).toBeTruthy();

      // Disabling the integration is a setting the user can turn back on; the same item
      // version keeps retrying on the normal schedule instead of being parked at infinity.
      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);

      // After the first one-minute backoff window it probes again (and doubles the backoff).
      yield* TestClock.adjust("60 seconds");
      yield* sync.drain();
      expect(test.mcmReads()).toBe(2);

      // Re-enabling the integration resumes synchronisation without an edit or manual refresh.
      // The background drain may probe alongside ours, so only require that it retried.
      test.recoverMcm();
      test.publish(2);
      yield* TestClock.adjust("2 minutes");
      yield* sync.drain();
      expect(test.mcmReads()).toBeGreaterThanOrEqual(3);
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncError).toBeNull();
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect.each(["not-found", "forbidden"] as const)(
  "parks a version after three consecutive terminal MCM %s lookups and recovers on edit or refresh",
  (reason) => {
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      const sync = yield* DeliverySync.DeliverySyncReactor;
      test.failMcm(reason);

      // The first two failures stay on the bounded 1min / 2min backoff.
      yield* sync.drain();
      expect(test.mcmReads()).toBe(1);
      yield* TestClock.adjust("60 seconds");
      yield* sync.drain();
      expect(test.mcmReads()).toBe(2);
      yield* TestClock.adjust("2 minutes");
      yield* sync.drain();
      expect(test.mcmReads()).toBe(3);

      // The third consecutive terminal failure parks this version for good.
      yield* TestClock.adjust("1 hour");
      yield* sync.drain();
      expect(test.mcmReads()).toBe(3);

      // Editing the item bumps its version, which makes the parked backoff stale.
      yield* test.edit();
      yield* sync.drain();
      expect(test.mcmReads()).toBe(4);

      // Explicit refresh clears the parked backoff; a repaired plan converges again.
      test.recoverMcm();
      test.publish(2);
      yield* sync.refresh(test.item().id);
      expect(test.mcmReads()).toBe(5);
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncError).toBeNull();
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect("resets the terminal MCM counter when another failure interrupts it", () => {
  const test = setup("meituan", 2);
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    const sync = yield* DeliverySync.DeliverySyncReactor;

    test.failMcm("not-found");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(1);
    yield* TestClock.adjust("60 seconds");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(2);

    // A timeout is not terminal, so it resets the run of terminal failures.
    test.failMcm("timeout");
    yield* TestClock.adjust("2 minutes");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(3);

    test.failMcm("not-found");
    yield* TestClock.adjust("4 minutes");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(4);
    yield* TestClock.adjust("8 minutes");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(5);

    // Had the timeout not reset the count, this would already be parked. It still probes once
    // more, and only the third consecutive terminal failure parks the version.
    yield* TestClock.adjust("16 minutes");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(6);
    yield* TestClock.adjust("1 hour");
    yield* sync.drain();
    expect(test.mcmReads()).toBe(6);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect("reads ONES transitions only when completing an open issue", () => {
  const test = setup("meituan", 2);
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const item = test.item();
    const json = yield* encodeItemJson(item);
    yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
    const sync = yield* DeliverySync.DeliverySyncReactor;

    // Without a complete release this drain only plans MCM work, so it needs no transitions.
    yield* sync.drain();
    expect(test.readTransitions().every((value) => value === false)).toBe(true);

    test.publish(2);
    yield* sync.drain();
    expect(test.readTransitions().some((value) => value === true)).toBe(true);
    expect(test.closed()).toBe(1);

    // The issue is now done, so later drains stay on the light read.
    const settled = test.readTransitions().length;
    yield* sync.drain();
    expect(test.readTransitions().slice(settled).includes(true)).toBe(false);
  }).pipe(Effect.provide(test.layer), Effect.scoped);
});

it.effect(
  "throttles settled delivery background polling to 15 minutes and bypasses on edit or manual refresh",
  () => {
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const gets = yield* Queue.unbounded<WorkItemId>();
      const issueReads = yield* Queue.unbounded<number>();
      const mcmReads = yield* Queue.unbounded<number>();
      const recorded = yield* Queue.unbounded<number>();
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* DeliverySync.DeliverySyncReactor;

      yield* TestClock.adjust("0 seconds");
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      test.publish(2);
      yield* sync.drain();
      expect(test.closed()).toBe(1);
      expect(test.item().delivery?.syncedRevision).toBe(1);

      const baselineReads = test.reads();
      const baselineMcmReads = test.mcmReads();
      test.onGet((id) => Queue.offer(gets, id));
      test.onRead(() => Queue.offer(issueReads, test.reads()));
      test.onMcmRead(() => Queue.offer(mcmReads, test.mcmReads()));
      test.onRecord((updated) => Queue.offer(recorded, updated.version));

      for (let minute = 1; minute <= 14; minute++) {
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(gets)).toBe(item.id);
      }
      expect(test.reads()).toBe(baselineReads);
      expect(test.mcmReads()).toBe(baselineMcmReads);

      test.reopen();
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      yield* Queue.take(recorded);
      expect(test.reads()).toBe(baselineReads + 1);
      expect(test.mcmReads()).toBe(baselineMcmReads + 1);
      expect(test.item().delivery?.evidence.anomaly).toContain("reopened");

      const readsBeforeEdit = test.reads();
      const mcmReadsBeforeEdit = test.mcmReads();
      yield* test.edit();
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(readsBeforeEdit + 1);
      expect(test.mcmReads()).toBe(mcmReadsBeforeEdit + 1);

      const readsBeforeManual = test.reads();
      const mcmReadsBeforeManual = test.mcmReads();
      yield* sync.refresh(item.id);
      expect(test.reads()).toBe(readsBeforeManual + 1);
      expect(test.mcmReads()).toBe(mcmReadsBeforeManual + 1);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "throttles awaiting_merge background polling to 5 minutes and wakes immediately once PRs merge",
  () => {
    const test = setup("meituan", 0);
    return Effect.gen(function* () {
      const gets = yield* Queue.unbounded<WorkItemId>();
      const issueReads = yield* Queue.unbounded<number>();
      const mcmReads = yield* Queue.unbounded<number>();
      const syncedItems = yield* Queue.unbounded<WorkItem>();
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* DeliverySync.DeliverySyncReactor;

      yield* TestClock.adjust("0 seconds");
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      test.publish(2);
      yield* sync.drain();
      expect(test.closed()).toBe(0);

      const baselineReads = test.reads();
      const baselineMcmReads = test.mcmReads();
      test.onGet((id) => Queue.offer(gets, id));
      test.onRead(() => Queue.offer(issueReads, test.reads()));
      test.onMcmRead(() => Queue.offer(mcmReads, test.mcmReads()));
      test.onRecord((updated) =>
        updated.delivery?.syncedRevision === 1 ? Queue.offer(syncedItems, updated) : Effect.void,
      );

      for (let minute = 1; minute <= 4; minute++) {
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(gets)).toBe(item.id);
      }
      expect(test.reads()).toBe(baselineReads);
      expect(test.mcmReads()).toBe(baselineMcmReads);
      expect(test.closed()).toBe(0);

      // After 5 minutes without PR changes, the throttle expires and probes external state once.
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 1);
      expect(test.mcmReads()).toBe(baselineMcmReads + 1);
      expect(test.closed()).toBe(0);

      // The next minute re-enters the 5-minute throttle window until PR status changes.
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      expect(test.reads()).toBe(baselineReads + 1);
      expect(test.mcmReads()).toBe(baselineMcmReads + 1);

      const readsBeforeMerge = test.reads();
      const mcmReadsBeforeMerge = test.mcmReads();
      test.setMergedCount(2);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      const completed = yield* Queue.take(syncedItems);
      expect(test.reads()).toBeGreaterThan(readsBeforeMerge);
      expect(test.mcmReads()).toBe(mcmReadsBeforeMerge + 1);
      expect(test.closed()).toBe(1);
      expect(completed.delivery?.syncedRevision).toBe(1);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);

it.effect(
  "throttles awaiting_release background polling to 5 minutes and wakes immediately on edit or manual refresh",
  () => {
    const test = setup("meituan", 2);
    return Effect.gen(function* () {
      const gets = yield* Queue.unbounded<WorkItemId>();
      const issueReads = yield* Queue.unbounded<number>();
      const mcmReads = yield* Queue.unbounded<number>();
      const sql = yield* SqlClient.SqlClient;
      const sync = yield* DeliverySync.DeliverySyncReactor;

      yield* TestClock.adjust("0 seconds");
      const item = test.item();
      const json = yield* encodeItemJson(item);
      yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json) VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
      // PRs are merged, MCM plan is reported, but release is not published yet.
      yield* sync.drain();
      expect(test.closed()).toBe(0);

      const baselineReads = test.reads();
      const baselineMcmReads = test.mcmReads();
      test.onGet((id) => Queue.offer(gets, id));
      test.onRead(() => Queue.offer(issueReads, test.reads()));
      test.onMcmRead(() => Queue.offer(mcmReads, test.mcmReads()));

      for (let minute = 1; minute <= 4; minute++) {
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(gets)).toBe(item.id);
      }
      expect(test.reads()).toBe(baselineReads);
      expect(test.mcmReads()).toBe(baselineMcmReads);

      // After 5 minutes the throttle expires and polls ONES + MCM once.
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(baselineReads + 1);
      expect(test.mcmReads()).toBe(baselineMcmReads + 1);

      // Next minute stays inside the fresh 5-minute window.
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      expect(test.reads()).toBe(baselineReads + 1);
      expect(test.mcmReads()).toBe(baselineMcmReads + 1);

      // An item edit (e.g. reporting a new MCM plan) increments version and wakes immediately.
      const readsBeforeEdit = test.reads();
      const mcmReadsBeforeEdit = test.mcmReads();
      yield* test.edit();
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(gets)).toBe(item.id);
      yield* Queue.take(issueReads);
      yield* Queue.take(mcmReads);
      expect(test.reads()).toBe(readsBeforeEdit + 1);
      expect(test.mcmReads()).toBe(mcmReadsBeforeEdit + 1);

      // Manual refresh bypasses the fresh 5-minute window immediately.
      yield* sync.refresh(item.id);
      expect(test.reads()).toBe(readsBeforeEdit + 2);
      expect(test.mcmReads()).toBe(mcmReadsBeforeEdit + 2);
    }).pipe(Effect.provide(test.layer), Effect.scoped);
  },
);
