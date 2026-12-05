import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import {
  WatchState,
  Publisher,
  validateConfig,
  acceptShellItem,
  hasReadOnlyScope,
} from "./watcher-core.mjs";
const now = 1_800_000_000_000;
NodeTest.mock.timers.enable({ apis: ["Date"], now });
const row = (id, extra = {}) => ({
  id,
  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
  latestRunId: null,
  status: "running",
  pendingRuntimeRequest: null,
  ...extra,
});
const snapshot = (threads) => ({
  kind: "snapshot",
  snapshot: { snapshotSequence: 1, threads, archivedThreads: [] },
});
const updated = (thread, sequence = 2) => ({ kind: "thread.updated", sequence, thread });
const synced = { kind: "synchronized" };
function setup(threads = []) {
  const events = [];
  const state = new WatchState("env", (event) => events.push(event));
  state.begin();
  state.item(snapshot(threads));
  state.item(synced);
  return { state, events };
}
NodeTest.test(
  "baseline suppresses historical records, emits root completion and ignores wake, stops, and children",
  () => {
    const old = row("old", {
      latestRunId: "oldrun",
      latestRunCompletedAt: now,
      status: "completed",
    });
    const { state, events } = setup([old]);
    state.item(updated(old));
    for (const t of [
      row("child", {
        lineage: { rootThreadId: "root", parentThreadId: "root", relationshipToParent: "subagent" },
      }),
      row("wake", { latestRunBackgroundWake: true }),
      row("stop", { latestRunStopRequested: true }),
      row("workflow", { workflowRun: {} }),
    ])
      state.item(
        updated({ ...t, latestRunId: t.id, latestRunCompletedAt: now, status: "completed" }),
      );
    state.item(
      updated(row("root", { latestRunId: "run1", latestRunCompletedAt: now, status: "completed" })),
    );
    NodeAssert.deepEqual(
      events.map((x) => [x.kind, x.threadId, x.eventId]),
      [["completed", "root", "completed:run1"]],
    );
  },
);
NodeTest.test("replay emits missed settled run and only final actionable child request", () => {
  const { state, events } = setup();
  state.begin();
  const child = row("child", {
    lineage: { rootThreadId: "root", parentThreadId: "root", relationshipToParent: "subagent" },
  });
  state.item(
    updated(
      { ...child, pendingRuntimeRequest: { id: "resolved", kind: "command", createdAt: now } },
      2,
    ),
  );
  state.item(updated(child, 3));
  state.item(
    updated(
      row("root", { latestRunId: "missed", latestRunCompletedAt: now, status: "completed" }),
      4,
    ),
  );
  state.item(updated(row("root", { latestRunId: "next", status: "running" }), 5));
  state.item(
    updated(
      { ...child, pendingRuntimeRequest: { id: "pending", kind: "user_input", createdAt: now } },
      6,
    ),
  );
  NodeAssert.equal(events.length, 0);
  state.item(synced);
  NodeAssert.deepEqual(
    events.map((x) => [x.kind, x.targetThreadId ?? x.threadId, x.eventId]),
    [
      ["completed", "root", "completed:missed"],
      ["input", "child", "input:pending"],
    ],
  );
  NodeAssert.equal(events[1].threadId, "root");
});
NodeTest.test("interrupted catch-up keeps the committed cursor", () => {
  const { state } = setup();
  state.begin();
  state.item(updated(row("x"), 42));
  NodeAssert.equal(state.sequence, 1);
  state.begin();
  NodeAssert.equal(state.pendingSequence, 1);
});
NodeTest.test("unknown request types are ignored and snapshot gap avoids old events", () => {
  const { state, events } = setup();
  state.begin();
  state.item(
    snapshot([
      row("old", {
        latestRunId: "historic",
        latestRunCompletedAt: now - 10000,
        status: "completed",
        pendingRuntimeRequest: { id: "unknown", kind: "dynamic_tool_call", createdAt: now },
      }),
    ]),
  );
  state.item(synced);
  NodeAssert.equal(events.length, 0);
});
NodeTest.test("publisher sends minimal payload and accepts acknowledgement", async () => {
  let sent, acknowledged;
  const done = new Promise((resolve) => {
    acknowledged = resolve;
  });
  const p = new Publisher(
    { pushUrl: "https://example.com/v1/events", publishToken: "secret" },
    async (url, options) => {
      sent = { url, options };
      return { ok: true, status: 204 };
    },
    acknowledged,
  );
  p.enqueue({ eventId: "id", kind: "completed", occurredAt: now });
  await done;
  NodeAssert.equal(sent.options.headers.authorization, "Bearer secret");
  NodeAssert.deepEqual(JSON.parse(sent.options.body), {
    eventId: "id",
    kind: "completed",
    occurredAt: now,
  });
});
NodeTest.test("rejects insecure or remote T3 origins and insecure worker URLs", () => {
  const c = {
    origin: "http://127.0.0.1:3773",
    t3Token: "t",
    publishToken: "p",
    pushUrl: "https://worker.example/v1/events",
    environmentId: "e",
  };
  NodeAssert.equal(validateConfig(c), c);
  NodeAssert.throws(() => validateConfig({ ...c, pushUrl: "http://worker.example/v1/events" }));
  NodeAssert.throws(() => validateConfig({ ...c, origin: "http://example.com" }));
});
NodeTest.test("restart reconciles only recent unacknowledged snapshot state", () => {
  const events = [];
  const s = new WatchState("env", (e) => events.push(e), {
    initializedAt: now - 1000,
    acknowledged: ["completed:acked"],
  });
  s.begin();
  s.item(
    snapshot([
      row("a", { latestRunId: "acked", status: "completed", latestRunCompletedAt: now }),
      row("b", { latestRunId: "missed", status: "failed", latestRunCompletedAt: now }),
      row("c", { latestRunId: "old", status: "completed", latestRunCompletedAt: now - 5000 }),
    ]),
  );
  s.item(synced);
  NodeAssert.deepEqual(
    events.map((e) => e.eventId),
    ["failed:missed"],
  );
});
NodeTest.test("resolving a request cancels a queued delivery", () => {
  const cancelled = [];
  const s = new WatchState(
    "env",
    () => {},
    null,
    (id) => cancelled.push(id),
  );
  s.begin();
  s.item(snapshot([]));
  s.item(synced);
  const t = row("child", {
    lineage: { rootThreadId: "root", parentThreadId: "root", relationshipToParent: "subagent" },
  });
  s.item(
    updated({ ...t, pendingRuntimeRequest: { id: "request", kind: "command", createdAt: now } }),
  );
  s.item(updated(t));
  NodeAssert.deepEqual(cancelled, ["approval:request"]);
});

NodeTest.test(
  "fork completion and fork approval route to the fork; children route to lineage root",
  () => {
    const { state, events } = setup();
    const fork = row("fork", {
      lineage: {
        rootThreadId: "original",
        parentThreadId: "original",
        relationshipToParent: "fork",
      },
      latestRunId: "fork-run",
      latestRunCompletedAt: now,
      status: "completed",
      pendingRuntimeRequest: { id: "fork-request", kind: "command", createdAt: now },
    });
    state.item(updated(fork));
    NodeAssert.deepEqual(
      events.map((e) => [e.kind, e.threadId]),
      [
        ["completed", "fork"],
        ["approval", "fork"],
      ],
    );
  },
);
NodeTest.test("old events are discarded both live and during restart snapshot", () => {
  const events = [];
  const s = new WatchState("env", (e) => events.push(e), {
    initializedAt: now - 3600000,
    acknowledged: [],
  });
  s.begin();
  s.item(
    snapshot([
      row("old", { latestRunId: "old", status: "completed", latestRunCompletedAt: now - 301000 }),
    ]),
  );
  s.item(synced);
  s.item(
    updated(
      row("other", {
        pendingRuntimeRequest: { id: "old-request", kind: "command", createdAt: now - 301000 },
      }),
    ),
  );
  NodeAssert.deepEqual(events, []);
});
NodeTest.test(
  "thread removal cancels queued pending request during normal and catchup streams",
  () => {
    const cancelled = [];
    const s = new WatchState(
      "env",
      () => {},
      null,
      (id) => cancelled.push(id),
    );
    s.begin();
    s.item(snapshot([]));
    s.item(synced);
    const t = row("child", {
      lineage: { rootThreadId: "root", parentThreadId: "root", relationshipToParent: "subagent" },
      pendingRuntimeRequest: { id: "request", kind: "command", createdAt: now },
    });
    s.item(updated(t));
    s.begin();
    s.item({ kind: "thread.removed", threadId: "child", sequence: 3 });
    s.item(synced);
    NodeAssert.deepEqual(cancelled, ["approval:request"]);
  },
);

NodeTest.test(
  "checkpoint is created only after an uninterrupted synchronized baseline",
  async () => {
    const events = [],
      saved = [];
    const state = new WatchState("env", (e) => events.push(e));
    const save = async () => saved.push(true);
    state.begin();
    await acceptShellItem(
      state,
      snapshot([
        row("historical", {
          latestRunId: "historic",
          status: "completed",
          latestRunCompletedAt: now,
        }),
      ]),
      save,
    );
    NodeAssert.equal(saved.length, 0);
    state.begin();
    await acceptShellItem(
      state,
      snapshot([
        row("historical", {
          latestRunId: "historic",
          status: "completed",
          latestRunCompletedAt: now,
        }),
      ]),
      save,
    );
    NodeAssert.equal(saved.length, 0);
    await acceptShellItem(state, synced, save);
    NodeAssert.equal(saved.length, 1);
    NodeAssert.deepEqual(events, []);
    state.item(
      updated(
        row("historical", {
          latestRunId: "historic",
          status: "completed",
          latestRunCompletedAt: now,
        }),
      ),
    );
    NodeAssert.deepEqual(events, []);
  },
);
NodeTest.test("baseline checkpoint failure does not establish the baseline", async () => {
  const state = new WatchState("env", () => {});
  state.begin();
  state.item(snapshot([]));
  await NodeAssert.rejects(
    acceptShellItem(state, synced, async () => {
      throw new Error("disk error");
    }),
  );
  NodeAssert.equal(state.initialized, false);
});
NodeTest.test("session must have exactly orchestration read permission", () => {
  NodeAssert.equal(
    hasReadOnlyScope({ authenticated: true, permissions: ["orchestration:read"] }),
    true,
  );
  NodeAssert.equal(hasReadOnlyScope({ authenticated: true, scopes: ["orchestration:read"] }), true);
  NodeAssert.equal(
    hasReadOnlyScope({
      authenticated: true,
      scopes: ["orchestration:read"],
      permissions: ["orchestration:read", "filesystem:read"],
    }),
    false,
  );
  NodeAssert.equal(
    hasReadOnlyScope({ authenticated: false, permissions: ["orchestration:read"] }),
    false,
  );
});

const completed = (id, at = now) =>
  row(id, { latestRunId: id, status: "completed", latestRunCompletedAt: at });

const requestRow = (id, extra = {}) =>
  row(id, {
    pendingRuntimeRequest: { id: `ask-${id}`, kind: "command", createdAt: now },
    ...extra,
  });

NodeTest.test(
  "first checkpoint suppresses baselined IDs across restart while retaining newer work",
  async () => {
    const checkpoint = { initializedAt: now - 15_000, acknowledged: [] };
    const events = [];
    const state = new WatchState("env", (event) => events.push(event.eventId));
    state.item(snapshot([completed("during-launch", now - 10_000)]));
    state.item(updated(completed("during-sync", now - 5000)));
    await acceptShellItem(state, synced, async (ids) => {
      checkpoint.acknowledged = ids;
    });
    NodeAssert.deepEqual(checkpoint.acknowledged, ["completed:during-launch"]);
    NodeAssert.deepEqual(events, ["completed:during-sync"]);
    const recovered = [];
    const restarted = new WatchState("env", (event) => recovered.push(event.eventId), checkpoint);
    restarted.item(
      snapshot([completed("during-launch", now - 10_000), completed("during-sync", now - 5000)]),
    );
    restarted.item(synced);
    NodeAssert.deepEqual(recovered, ["completed:during-sync"]);
  },
);

NodeTest.test(
  "replay suppresses completions for removed threads and retains restored requests",
  () => {
    const deliveries = [];
    const cancellations = [];
    const state = new WatchState(
      "env",
      (event) => deliveries.push(event.eventId),
      null,
      (id) => cancellations.push(id),
    );
    state.item(snapshot([]));
    state.item(synced);
    state.item(updated(requestRow("restore")));
    state.begin();
    state.item(updated(completed("deleted"), 3));
    state.item({ kind: "thread.removed", location: "active", threadId: "deleted", sequence: 4 });
    state.item(updated(completed("restore"), 5));
    state.item({ kind: "thread.removed", location: "active", threadId: "restore", sequence: 6 });
    state.item({ ...updated(requestRow("deleted"), 7), location: "archive" });
    state.item(updated(requestRow("restore"), 8));
    state.item(synced);
    NodeAssert.deepEqual(deliveries, ["approval:ask-restore"]);
    NodeAssert.deepEqual(cancellations, []);
    NodeAssert.equal(state.sequence, 8);
  },
);

NodeTest.test(
  "only a synchronized full snapshot cancels requests missing from the active shell",
  () => {
    const cancellations = [];
    const state = new WatchState(
      "env",
      () => {},
      null,
      (id) => cancellations.push(id),
    );
    state.item(snapshot([]));
    state.item(synced);
    state.item(updated(requestRow("missing"), 2));
    state.item(updated(requestRow("retained"), 3));
    const fullSnapshot = {
      kind: "snapshot",
      snapshot: {
        snapshotSequence: 5,
        threads: [requestRow("retained")],
        archivedThreads: [requestRow("missing")],
      },
    };
    const enrichment = {
      kind: "snapshot",
      resolvedRepositoryIdentityRoots: [],
      snapshot: { snapshotSequence: 99, threads: [], archivedThreads: [] },
    };
    state.item(enrichment);
    NodeAssert.equal(state.snapshotReplay, false);
    state.begin();
    state.item(fullSnapshot);
    state.item(enrichment);
    NodeAssert.deepEqual(cancellations, []);
    state.begin();
    state.item(enrichment);
    state.item(synced);
    NodeAssert.deepEqual(cancellations, []);
    NodeAssert.equal(state.sequence, 3);
    state.begin();
    state.item(fullSnapshot);
    state.item(enrichment);
    state.item(synced);
    NodeAssert.deepEqual(cancellations, ["approval:ask-missing"]);
    NodeAssert.deepEqual([...state.pending.keys()], ["retained"]);
    NodeAssert.equal(state.sequence, 5);
  },
);

NodeTest.test(
  "request alerts target the owning thread and retain the prior receipt key for subagents",
  () => {
    const { state, events } = setup();
    state.item(
      updated(
        requestRow("fork", {
          lineage: { rootThreadId: "root", parentThreadId: "root", relationshipToParent: "fork" },
        }),
      ),
    );
    state.item(
      updated(
        requestRow("child", {
          lineage: {
            rootThreadId: "root",
            parentThreadId: "fork",
            relationshipToParent: "subagent",
          },
        }),
      ),
    );
    state.item(
      updated(
        requestRow("side", {
          lineage: {
            rootThreadId: "root",
            parentThreadId: "fork",
            relationshipToParent: "fork",
            sideChat: true,
          },
        }),
      ),
    );
    state.item(
      updated(
        requestRow("step", {
          lineage: {
            rootThreadId: "step",
            parentThreadId: null,
            relationshipToParent: null,
            workflowStep: true,
          },
        }),
      ),
    );
    NodeAssert.deepEqual(
      events.map(({ threadId, targetThreadId }) => [threadId, targetThreadId ?? threadId]),
      [
        ["fork", "fork"],
        ["root", "child"],
        ["side", "side"],
        ["step", "step"],
      ],
    );
  },
);

NodeTest.test("rejected queue admission leaves the event eligible to be observed again", () => {
  const attempted = [];
  const state = new WatchState("env", ({ eventId }) => {
    attempted.push(eventId);
    return attempted.length > 1;
  });
  state.item(snapshot([]));
  state.item(synced);
  const update = updated(requestRow("overflow"));
  for (let index = 0; index < 3; index++) state.item(update);
  NodeAssert.deepEqual(attempted, ["approval:ask-overflow", "approval:ask-overflow"]);
});

const settlePublisher = () => new Promise(setImmediate);
const publisherConfig = { pushUrl: "https://worker.example/v1/events", publishToken: "fixture" };
const publishEvent = (eventId, kind = "completed") => ({ eventId, kind, occurredAt: now });

NodeTest.test(
  "a leased retry waits for Retry-After while later alerts are delivered",
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => NodeTest.mock.timers.setTime(now));
    const attempted = [];
    const acknowledged = [];
    const publisher = new Publisher(
      publisherConfig,
      async (_url, { body }) => {
        const { eventId } = JSON.parse(body);
        attempted.push(eventId);
        return attempted.length === 1
          ? new Response(null, { status: 409, headers: { "Retry-After": "12" } })
          : new Response(null, { status: 200 });
      },
      (id) => acknowledged.push(id),
    );
    publisher.enqueue(publishEvent("leased"));
    await settlePublisher();
    publisher.enqueue(publishEvent("approval", "approval"));
    await settlePublisher();
    NodeAssert.deepEqual(acknowledged, ["approval"]);
    NodeTest.mock.timers.setTime(now + 11_999);
    t.mock.timers.tick(11_999);
    NodeAssert.deepEqual(attempted, ["leased", "approval"]);
    NodeTest.mock.timers.setTime(now + 12_000);
    t.mock.timers.tick(1);
    await settlePublisher();
    NodeAssert.deepEqual(acknowledged, ["approval", "leased"]);
  },
);

NodeTest.test(
  "transport retry yields to newer events and expires without a last-minute send",
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => NodeTest.mock.timers.setTime(now));
    const attempted = [];
    const publisher = new Publisher(publisherConfig, async (_url, { body }) => {
      const { eventId } = JSON.parse(body);
      attempted.push(eventId);
      if (eventId === "offline") throw new Error("offline");
      return new Response(null, { status: 200 });
    });
    publisher.enqueue({ ...publishEvent("offline"), occurredAt: now - 299_500 });
    publisher.enqueue(publishEvent("healthy"));
    await settlePublisher();
    NodeAssert.deepEqual(attempted, ["offline", "healthy"]);
    NodeTest.mock.timers.setTime(now + 500);
    t.mock.timers.tick(500);
    await settlePublisher();
    NodeAssert.deepEqual(attempted, ["offline", "healthy"]);
    NodeAssert.equal(publisher.queue.size, 0);
  },
);

NodeTest.test(
  "disconnected watcher aborts an in-flight request and waits for reconciliation",
  async () => {
    const attempted = [];
    let signal;
    const publisher = new Publisher(publisherConfig, async (_url, options) => {
      const { eventId } = JSON.parse(options.body);
      attempted.push(eventId);
      if (eventId === "stale") {
        signal = options.signal;
        return new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      }
      return new Response(null, { status: 200 });
    });
    publisher.enqueue(publishEvent("stale", "approval"));
    publisher.setRequestsPaused(true);
    NodeAssert.equal(signal.aborted, true);
    publisher.enqueue(publishEvent("retained", "input"));
    publisher.enqueue(publishEvent("completed"));
    await settlePublisher();
    NodeAssert.deepEqual(attempted, ["stale", "completed"]);
    publisher.cancel("stale");
    publisher.setRequestsPaused(false);
    await settlePublisher();
    NodeAssert.deepEqual(attempted, ["stale", "completed", "retained"]);
  },
);

NodeTest.test(
  "new alerts go before an eligible retry after another request held the connection",
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => NodeTest.mock.timers.setTime(now));
    const attempted = [];
    let release;
    const publisher = new Publisher(publisherConfig, async (_url, { body }) => {
      const { eventId } = JSON.parse(body);
      attempted.push(eventId);
      if (attempted.length === 1) return new Response(null, { status: 503 });
      if (eventId === "slow")
        return new Promise((resolve) => {
          release = resolve;
        });
      return new Response(null, { status: 200 });
    });
    publisher.enqueue(publishEvent("retry"));
    await settlePublisher();
    publisher.enqueue(publishEvent("slow"));
    publisher.enqueue(publishEvent("new"));
    NodeTest.mock.timers.setTime(now + 1500);
    t.mock.timers.tick(1500);
    release(new Response(null, { status: 200 }));
    await settlePublisher();
    NodeAssert.deepEqual(attempted, ["retry", "slow", "new", "retry"]);
  },
);

NodeTest.test("a hidden pending request can alert if it becomes the shell summary again", () => {
  const queued = new Set();
  const events = [];
  const state = new WatchState(
    "env",
    ({ eventId }) => {
      events.push(eventId);
      queued.add(eventId);
      return true;
    },
    null,
    (id) => queued.delete(id),
  );
  state.item(snapshot([]));
  state.item(synced);
  const first = requestRow("thread");
  const second = requestRow("thread", {
    pendingRuntimeRequest: { id: "second", kind: "command", createdAt: now },
  });
  state.item(updated(first, 2));
  state.item(updated(second, 3));
  state.item(updated(first, 4));
  NodeAssert.deepEqual(events, ["approval:ask-thread", "approval:second", "approval:ask-thread"]);
  queued.delete("approval:ask-thread");
  state.item(updated(row("thread"), 5));
  state.item(updated(first, 6));
  NodeAssert.equal(events.length, 3);
});
