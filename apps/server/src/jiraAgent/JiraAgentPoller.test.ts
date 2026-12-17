import { assert, describe, it } from "@effect/vitest";
import {
  fail,
  JiraApi,
  type JiraAgentComment,
  type JiraAgentIssue,
  type JiraHistory,
} from "@t3tools/issue-tracker-jira/server/JiraApi";
import { IssueTrackerAccount } from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as JiraAgentPoller from "./JiraAgentPoller.ts";
import * as JiraAgentSiteLimiter from "./JiraAgentSiteLimiter.ts";
import * as JiraAgentStore from "./JiraAgentStore.ts";
import { accountRow, memoryStore } from "./testKit.ts";

const NOW = 1_800_000_000_000;
const ISO = "2026-05-01T10:00:00.000Z";

describe("buildJql", () => {
  const base = {
    sinceMs: 1_000_000.7,
    projectKeys: ["ENG", "OPS"],
    botOnly: true,
    assignee: "bot-1",
    pipelineNames: ["Code Review"],
    activeIssueKeys: ["ENG-4"],
    triggers: true,
  };

  it("searches assignment, labels and active sessions in routed projects, oldest change first", () => {
    assert.strictEqual(
      JiraAgentPoller.buildJql(base),
      'updated >= 1000000 AND ((project in ("ENG", "OPS") AND (assignee = "bot-1" OR labels in ' +
        '("j4", "j4:chat", "j4:pipeline/Code-Review", "j4:pipeline/code-review", ' +
        '"j4:pipeline/Code_Review", "j4:pipeline/code_review"))) OR key in ("ENG-4")) ' +
        "ORDER BY updated ASC",
    );
  });

  it("spells a pipeline label with - and _ for any run of spaces, - and _", () => {
    const jql = JiraAgentPoller.buildJql({ ...base, pipelineNames: ["snake_case  name"] });
    assert.ok(jql?.includes('"j4:pipeline/snake-case-name"'));
    assert.ok(jql?.includes('"j4:pipeline/snake_case_name"'));
  });

  it("leaves out the assignee for a shared account and the triggers when off", () => {
    const shared = JiraAgentPoller.buildJql({ ...base, botOnly: false, pipelineNames: [] });
    assert.ok(shared !== null && !shared.includes("assignee"));
    assert.strictEqual(
      JiraAgentPoller.buildJql({ ...base, triggers: false }),
      'updated >= 1000000 AND (key in ("ENG-4")) ORDER BY updated ASC',
    );
  });

  it("is null when there is nothing to look for", () => {
    assert.strictEqual(
      JiraAgentPoller.buildJql({ ...base, projectKeys: [], activeIssueKeys: [] }),
      null,
    );
    assert.strictEqual(
      JiraAgentPoller.buildJql({ ...base, triggers: false, activeIssueKeys: [] }),
      null,
    );
  });

  it("escapes quotes and backslashes", () => {
    assert.strictEqual(JiraAgentPoller.escapeJql('a"b\\c\nd'), '"a\\"b\\\\c d"');
    const jql = JiraAgentPoller.buildJql({ ...base, assignee: 'x" OR project = "SECRET' });
    assert.ok(jql?.includes('assignee = "x\\" OR project = \\"SECRET"'));
  });
});

describe("pollInterval", () => {
  it("polls every 30 s, and sweeps every 5 min while webhooks arrive", () => {
    assert.strictEqual(JiraAgentPoller.pollInterval({ lastDeliveryAt: null, now: NOW }), 30_000);
    assert.strictEqual(
      JiraAgentPoller.pollInterval({ lastDeliveryAt: NOW - 9 * 60_000, now: NOW }),
      300_000,
    );
    assert.strictEqual(
      JiraAgentPoller.pollInterval({ lastDeliveryAt: NOW - 11 * 60_000, now: NOW }),
      30_000,
    );
  });
});

const issue = (overrides: Partial<JiraAgentIssue> = {}): JiraAgentIssue => ({
  id: "10001",
  key: "ENG-1",
  summary: "Fix it",
  projectKey: "ENG",
  projectTypeKey: "software",
  labels: [],
  assignee: { accountId: "bot-1" },
  reporter: null,
  creator: null,
  status: { name: "To Do", categoryKey: "new" },
  transitions: [],
  created: ISO,
  updated: ISO,
  ...overrides,
});

const assigned: JiraHistory = {
  id: "50",
  created: "2026-05-01T10:00:00.000+0000",
  author: { accountId: "alice", displayName: "Alice" },
  items: [
    {
      field: "assignee",
      fieldId: "assignee",
      from: null,
      to: "bot-1",
      fromString: null,
      toString: null,
    },
  ],
};

interface Calls {
  readonly accounts: Array<string | null>;
  readonly changelog: Array<unknown>;
  readonly comments: Array<unknown>;
  readonly searches: Array<string>;
}

const withoutGate = (call: object) =>
  Object.fromEntries(Object.entries(call).filter(([key]) => key !== "gate"));

const harness = (script: {
  readonly search?: () => ReadonlyArray<string>;
  /** Each hit's `updated`; by default a new value every search, so nothing is skipped. */
  readonly updated?: () => string;
  readonly searchFails?: (jql: string) => boolean;
  /** Issues that read as not found. */
  readonly missing?: ReadonlyArray<string>;
  readonly changelog?: (call: unknown) => ReadonlyArray<JiraHistory>;
  readonly comments?: () => ReadonlyArray<JiraAgentComment>;
  readonly failWith?: ReturnType<typeof fail>;
  readonly onEvents?: (events: unknown) => Effect.Effect<void>;
  readonly allowed?: boolean;
}) => {
  const calls: Calls = { accounts: [], changelog: [], comments: [], searches: [] };
  const received: Array<unknown> = [];
  const record = Effect.gen(function* () {
    calls.accounts.push(yield* IssueTrackerAccount);
  });
  const withFailure = <A>(value: A) =>
    script.failWith === undefined ? Effect.succeed(value) : Effect.fail(script.failWith);
  const fake: Pick<
    JiraApi["Service"],
    "search" | "getAgentIssue" | "changelogSince" | "commentsSince"
  > = {
    search: ({ jql }) =>
      record.pipe(
        Effect.tap(() => Effect.sync(() => void calls.searches.push(jql))),
        Effect.andThen(
          script.searchFails?.(jql) === true
            ? Effect.fail(fail("search", "failed", "An issue with key 'ENG-9' does not exist."))
            : withFailure({
                issues: (script.search?.() ?? []).map(
                  (key) =>
                    ({
                      key,
                      fields: {
                        updated: script.updated?.() ?? String(calls.searches.length),
                      },
                    }) as never,
                ),
                nextPageToken: null,
              }),
        ),
      ),
    getAgentIssue: (key) =>
      record.pipe(
        Effect.andThen(
          script.missing?.includes(key) === true
            ? Effect.fail(fail("getAgentIssue", "not-found", "Issue does not exist"))
            : withFailure(issue({ key })),
        ),
      ),
    changelogSince: (call) =>
      record.pipe(
        Effect.tap(() => Effect.sync(() => void calls.changelog.push(withoutGate(call)))),
        Effect.andThen(
          withFailure({
            histories: script.changelog?.(call) ?? [],
            latestId: (script.changelog?.(call) ?? []).at(-1)?.id ?? null,
            truncated: false,
          }),
        ),
      ),
    commentsSince: (call) =>
      record.pipe(
        Effect.tap(() => Effect.sync(() => void calls.comments.push(withoutGate(call)))),
        Effect.andThen(withFailure({ comments: script.comments?.() ?? [], truncated: false })),
      ),
  };
  const jira = Layer.succeed(JiraApi, fake as JiraApi["Service"]);
  const hooks = Layer.effect(
    JiraAgentPoller.JiraAgentPollerHooks,
    Effect.gen(function* () {
      const store = yield* JiraAgentStore.JiraAgentStore;
      return {
        onEvents: (input) =>
          (script.onEvents ?? (() => Effect.void))(input.events).pipe(
            Effect.tap(() => Effect.sync(() => void received.push(...input.events))),
          ),
        pipelineNames: Effect.succeed(["Code Review"]),
        allowed: Effect.succeed(script.allowed ?? true),
        issueGone: (sessionId) =>
          store.updateSession(sessionId, { state: "stopped" }, "2026-05-01T10:00:00.000Z"),
      };
    }),
  );
  const layer = JiraAgentPoller.layer.pipe(
    Layer.provide(jira),
    Layer.provide(hooks),
    Layer.provide(JiraAgentSiteLimiter.layer),
    Layer.provideMerge(memoryStore),
  );
  return { calls, received, layer };
};

const activeSession = (issueKey: string): JiraAgentStore.SessionRow => ({
  sessionId: "s1",
  accountId: null,
  issueKey,
  issueId: "9",
  projectKey: "ENG",
  kind: "thread",
  threadId: null,
  pipelineRunId: null,
  state: "working",
  startedBy: "label",
  triggerPersonId: null,
  triggerPersonName: null,
  pending: [],
  meta: {},
  lastActivityAt: ISO,
  createdAt: ISO,
  updatedAt: ISO,
});

const setup = Effect.gen(function* () {
  const store = yield* JiraAgentStore.JiraAgentStore;
  yield* TestClock.setTime(NOW);
  yield* store.upsertAccount(accountRow(), ISO);
  yield* store.upsertRoute({
    accountId: null,
    projectKey: "ENG",
    projectName: "Engineering",
    enabled: true,
    projectId: null,
    defaultPipelineId: null,
    runtimeMode: null,
    allowedPeople: [],
  });
  return store;
});

describe("JiraAgentPoller", () => {
  it.effect("seeds a first sighting from now minus the margin and replays nothing after", () => {
    const h = harness({
      search: () => ["ENG-1"],
      changelog: (call) => ((call as { afterId?: string }).afterId === undefined ? [assigned] : []),
    });
    return Effect.gen(function* () {
      const store = yield* setup;
      const poller = yield* JiraAgentPoller.JiraAgentPoller;
      const first = yield* poller.pollOnce(null);
      assert.deepStrictEqual(first, { issues: 1, events: 1, status: "ok" });
      assert.deepStrictEqual(
        h.received.map((event) => (event as { kind: string }).kind),
        ["assigned"],
      );
      assert.deepStrictEqual(h.calls.changelog[0], {
        key: "ENG-1",
        createdAfter: NOW - JiraAgentPoller.POLL_MARGIN_MS,
      });
      assert.deepStrictEqual(yield* store.getCursor(null, "ENG-1"), {
        lastHistoryId: "50",
        lastCommentId: null,
        lastCommentCreated: null,
        seededAt: NOW - JiraAgentPoller.POLL_MARGIN_MS,
        issueUpdated: ISO,
      });

      yield* poller.pollOnce(null);
      assert.deepStrictEqual(h.calls.changelog[1], { key: "ENG-1", afterId: "50" });
      assert.strictEqual(h.received.length, 1);
      assert.ok(h.calls.accounts.every((account) => account === null));
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("moves the window on and reads a failed issue again directly", () => {
    let failures = 1;
    let searches = 0;
    const h = harness({
      search: () => (searches++ === 0 ? ["ENG-1"] : []),
      changelog: () => [assigned],
      onEvents: () => (failures-- > 0 ? Effect.die("boom") : Effect.void),
    });
    return Effect.gen(function* () {
      const store = yield* setup;
      const poller = yield* JiraAgentPoller.JiraAgentPoller;
      const first = yield* poller.pollOnce(null);
      assert.strictEqual(first.status, "failed");
      assert.strictEqual(yield* store.getCursor(null, "ENG-1"), null);
      assert.strictEqual((yield* store.getAccount(null))?.lastPolledAt, NOW);
      // Kept as a stored delivery too, so a restart before the retry still reads the issue.
      assert.deepStrictEqual(
        (yield* store.unprocessedDeliveries(0)).map((row) => row.issueKey),
        ["ENG-1"],
      );
      const second = yield* poller.pollOnce(null);
      assert.strictEqual(second.status, "ok");
      assert.strictEqual(h.received.length, 1);
      assert.deepStrictEqual(yield* store.unprocessedDeliveries(0), []);
      assert.deepStrictEqual(h.calls.changelog[1], {
        key: "ENG-1",
        createdAfter: NOW - JiraAgentPoller.POLL_MARGIN_MS,
      });
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("skips a hit whose updated time has not moved since it was read", () => {
    let updated = ISO;
    const h = harness({ search: () => ["ENG-1"], updated: () => updated });
    return Effect.gen(function* () {
      yield* setup;
      const poller = yield* JiraAgentPoller.JiraAgentPoller;
      yield* poller.pollOnce(null);
      yield* poller.pollOnce(null);
      assert.strictEqual(h.calls.changelog.length, 1);
      updated = "2026-05-01T10:05:00.000+0000";
      yield* poller.pollOnce(null);
      assert.strictEqual(h.calls.changelog.length, 2);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("stops the session of a deleted issue that broke the search for active keys", () => {
    const h = harness({
      search: () => ["ENG-1"],
      searchFails: (jql) => jql.includes("key in"),
      missing: ["ENG-9"],
    });
    return Effect.gen(function* () {
      const store = yield* setup;
      const poller = yield* JiraAgentPoller.JiraAgentPoller;
      yield* store.insertSession(activeSession("ENG-9"));
      const summary = yield* poller.pollOnce(null);
      assert.strictEqual(summary.status, "ok");
      assert.strictEqual(h.calls.searches.length, 2);
      assert.ok(!h.calls.searches[1]?.includes("key in"));
      assert.strictEqual((yield* store.getSession("s1"))?.state, "stopped");
      assert.deepStrictEqual(yield* store.activeIssueKeys(null), []);
      assert.ok(h.calls.changelog.length === 1);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("reads one issue at a time, so a concurrent read sees the saved cursor", () => {
    const h = harness({
      changelog: (call) => ((call as { afterId?: string }).afterId === undefined ? [assigned] : []),
      onEvents: () => Effect.yieldNow,
    });
    return Effect.gen(function* () {
      yield* setup;
      const poller = yield* JiraAgentPoller.JiraAgentPoller;
      yield* Effect.all([poller.processIssue(null, "ENG-1"), poller.processIssue(null, "ENG-1")], {
        concurrency: 2,
      });
      assert.strictEqual(h.received.length, 1);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("marks the account needs-reconnect on 401 and stops polling it", () => {
    const h = harness({
      search: () => ["ENG-1"],
      failWith: fail("search", "unauthenticated", "rejected"),
    });
    return Effect.gen(function* () {
      const store = yield* setup;
      const poller = yield* JiraAgentPoller.JiraAgentPoller;
      assert.strictEqual((yield* poller.pollOnce(null)).status, "unauthorized");
      assert.strictEqual((yield* store.getAccount(null))?.status, "needs-reconnect");
      const calls = h.calls.searches.length;
      assert.strictEqual((yield* poller.pollOnce(null)).status, "skipped");
      assert.strictEqual(h.calls.searches.length, calls);
      assert.strictEqual(yield* poller.shouldRun, false);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("a woken issue runs the same path and marks its deliveries processed", () => {
    const h = harness({ changelog: () => [assigned] });
    return Effect.gen(function* () {
      const store = yield* setup;
      const poller = yield* JiraAgentPoller.JiraAgentPoller;
      yield* store.insertDelivery({
        deliveryId: "d1",
        accountId: null,
        issueKey: "ENG-1",
        receivedAt: NOW - 1_000,
      });
      const outcome = yield* poller.processIssue(null, "ENG-1", {
        via: "webhook",
        seedFrom: NOW - 60_000,
      });
      assert.deepStrictEqual(outcome, { _tag: "processed", events: 1 });
      assert.deepStrictEqual(h.calls.changelog[0], { key: "ENG-1", createdAfter: NOW - 60_000 });
      assert.deepStrictEqual(yield* store.unprocessedDeliveries(0), []);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("tries a failed webhook wake again after a delay", () => {
    let failures = 1;
    const h = harness({
      changelog: () => [assigned],
      onEvents: () => (failures-- > 0 ? Effect.die("boom") : Effect.void),
    });
    return Effect.gen(function* () {
      const store = yield* setup;
      yield* store.setEnabled(true);
      const poller = yield* JiraAgentPoller.JiraAgentPoller;
      yield* poller.wake({ accountId: null, issueKey: "ENG-1", receivedAt: NOW });
      const fiber = yield* Effect.forkChild(poller.run);
      yield* TestClock.adjust(1_000);
      assert.strictEqual(failures, 0);
      assert.strictEqual(h.received.length, 0);
      yield* TestClock.adjust(60_000);
      assert.strictEqual(h.received.length, 1);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("limits a pass to active sessions when the agent is off", () => {
    const h = harness({ allowed: false });
    return Effect.gen(function* () {
      const store = yield* setup;
      const poller = yield* JiraAgentPoller.JiraAgentPoller;
      yield* poller.pollOnce(null);
      assert.deepStrictEqual(h.calls.searches, []);
      yield* store.insertSession(activeSession("ENG-9"));
      yield* poller.pollOnce(null);
      assert.ok(h.calls.searches[0]?.includes('key in ("ENG-9")'));
      assert.ok(!h.calls.searches[0]?.includes("labels"));
    }).pipe(Effect.provide(h.layer));
  });

  it.effect("runs only with an allowed enabled connected account, or pending work", () => {
    const h = harness({});
    return Effect.gen(function* () {
      const store = yield* setup;
      const poller = yield* JiraAgentPoller.JiraAgentPoller;
      assert.strictEqual(yield* poller.shouldRun, false);
      yield* store.setEnabled(true);
      assert.strictEqual(yield* poller.shouldRun, true);
      yield* store.setEnabled(false);
      assert.strictEqual(yield* poller.shouldRun, false);
    }).pipe(Effect.provide(h.layer));
  });
});
