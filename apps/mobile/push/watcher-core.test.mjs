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
    events.map((x) => [x.kind, x.threadId, x.eventId]),
    [
      ["completed", "root", "completed:missed"],
      ["input", "root", "input:pending"],
    ],
  );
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
