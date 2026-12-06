import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { WatchState, WatcherError } from "./watcher-core.mjs";
import {
  createCheckpointStore,
  finalReplyText,
  readFinalReply,
  handleShellItem,
  loadCheckpoint,
  loadWatcherConfig,
  readAuthResponse,
  runWatcherLoop,
  runWatcherStep,
} from "./watcher.mjs";

const now = 1_800_000_000_000;
const validConfig = {
  origin: "http://127.0.0.1:3773",
  t3Token: "read-only-token",
  publishToken: "worker-secret",
  pushUrl: "https://worker.example/v1/events",
  environmentId: "env-1",
};

const tempDirs = [];

async function makeTempDir() {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "halo-watcher-test-"));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now });
});

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    await NodeFSP.rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

test("loadWatcherConfig validates config file and rejects missing path", async () => {
  await NodeAssert.rejects(() => loadWatcherConfig(undefined), /HALO_PUSH_CONFIG/);
  const dir = await makeTempDir();
  const configPath = NodePath.join(dir, "config.json");
  await NodeFSP.writeFile(configPath, JSON.stringify(validConfig));
  NodeAssert.deepEqual(await loadWatcherConfig(configPath), validConfig);
});

test("loadCheckpoint handles fresh ENOENT, valid persisted state, and invalid payloads", async () => {
  const dir = await makeTempDir();
  const statePath = NodePath.join(dir, "config.json.state");

  const fresh = await loadCheckpoint(statePath, "env-1");
  NodeAssert.equal(fresh.isFresh, true);
  NodeAssert.deepEqual(fresh.checkpoint, {
    initializedAt: now,
    acknowledged: [],
    environmentId: "env-1",
  });

  await NodeFSP.writeFile(
    statePath,
    JSON.stringify({
      environmentId: "env-1",
      initializedAt: now - 5_000,
      acknowledged: ["completed:r1"],
    }),
  );
  const existing = await loadCheckpoint(statePath, "env-1");
  NodeAssert.equal(existing.isFresh, false);
  NodeAssert.deepEqual(existing.checkpoint, {
    initializedAt: now - 5_000,
    acknowledged: ["completed:r1"],
    environmentId: "env-1",
  });

  await NodeFSP.writeFile(
    statePath,
    JSON.stringify({ environmentId: "wrong-env", initializedAt: now, acknowledged: [] }),
  );
  await NodeAssert.rejects(() => loadCheckpoint(statePath, "env-1"), /Invalid checkpoint/);
});

test("createCheckpointStore writes atomically with link on first create and rename on retry", async () => {
  const dir = await makeTempDir();
  const statePath = NodePath.join(dir, "config.json.state");
  const initial = { initializedAt: now, acknowledged: [], environmentId: "env-1" };
  const store = createCheckpointStore(statePath, initial, true);

  let emitAttempts = 0;
  const state = new WatchState("env-1", () => {
    emitAttempts += 1;
    if (emitAttempts === 1) throw new Error("transient downstream error");
    return true;
  });
  const pausedHistory = [];
  const publisher = { setRequestsPaused: (paused) => pausedHistory.push(paused) };
  const logger = { log: () => {}, error: () => {} };

  const snapshot = {
    kind: "snapshot",
    snapshot: {
      snapshotSequence: 1,
      threads: [
        {
          id: "t-old",
          lineage: { rootThreadId: "t-old", parentThreadId: null, relationshipToParent: null },
          latestRunId: "old-run",
          latestRunCompletedAt: now,
          status: "completed",
          pendingRuntimeRequest: null,
        },
      ],
      archivedThreads: [],
    },
  };
  const liveUpdate = {
    kind: "thread.updated",
    sequence: 2,
    thread: {
      id: "t-new",
      lineage: { rootThreadId: "t-new", parentThreadId: null, relationshipToParent: null },
      latestRunId: "new-run",
      latestRunCompletedAt: now,
      status: "completed",
      pendingRuntimeRequest: null,
    },
  };

  state.begin();
  await handleShellItem(state, snapshot, store, publisher, logger);
  await handleShellItem(state, liveUpdate, store, publisher, logger);
  await NodeAssert.rejects(
    () => handleShellItem(state, { kind: "synchronized" }, store, publisher, logger),
    /transient downstream error/,
  );

  NodeAssert.equal(state.initialized, false);
  NodeAssert.equal(store.isFresh, false);
  const firstStat = await NodeFSP.stat(statePath);
  NodeAssert.equal(firstStat.mode & 0o777, 0o600);

  // Retry after downstream throw must rename instead of failing with EEXIST on link().
  state.begin();
  await handleShellItem(state, snapshot, store, publisher, logger);
  await handleShellItem(state, liveUpdate, store, publisher, logger);
  await handleShellItem(state, { kind: "synchronized" }, store, publisher, logger);

  NodeAssert.equal(state.initialized, true);
  NodeAssert.deepEqual(pausedHistory, [false]);
  const persisted = JSON.parse(await NodeFSP.readFile(statePath, "utf8"));
  NodeAssert.deepEqual(persisted.acknowledged, ["completed:old-run"]);
  const entries = await NodeFSP.readdir(dir);
  NodeAssert.deepEqual(entries, ["config.json.state"]);
});

test("fresh createCheckpointStore rejects if state file already exists before first link", async () => {
  const dir = await makeTempDir();
  const statePath = NodePath.join(dir, "config.json.state");
  await NodeFSP.writeFile(statePath, JSON.stringify({ sentinel: true }));
  const store = createCheckpointStore(
    statePath,
    { initializedAt: now, acknowledged: [], environmentId: "env-1" },
    true,
  );
  await NodeAssert.rejects(
    () =>
      store.save({ initializedAt: now, acknowledged: ["completed:r1"], environmentId: "env-1" }),
    (error) => error instanceof WatcherError && error.code === "checkpoint_write",
  );
  NodeAssert.equal(store.isFresh, true);
  NodeAssert.deepEqual(JSON.parse(await NodeFSP.readFile(statePath, "utf8")), { sentinel: true });
});

test("readAuthResponse parses JSON and cancels unread response bodies on auth and HTTP errors", async () => {
  const cancelled = [];
  const makeErrorResponse = (status, label) => ({
    ok: false,
    status,
    body: {
      cancel: async () => {
        cancelled.push(label);
      },
    },
    json: async () => {
      throw new Error("should not parse error body");
    },
  });

  const ok = await readAuthResponse(
    validConfig,
    "/api/auth/session",
    "GET",
    "session",
    async (url, options) => {
      NodeAssert.equal(url.toString(), "http://127.0.0.1:3773/api/auth/session");
      NodeAssert.equal(options.method, "GET");
      NodeAssert.equal(options.headers.authorization, "Bearer read-only-token");
      return new Response(JSON.stringify({ authenticated: true }), { status: 200 });
    },
  );
  NodeAssert.deepEqual(ok, { authenticated: true });

  await NodeAssert.rejects(
    () =>
      readAuthResponse(validConfig, "/api/auth/session", "GET", "session", async () =>
        makeErrorResponse(401, "401"),
      ),
    (error) => error instanceof WatcherError && error.code === "session_auth",
  );
  await NodeAssert.rejects(
    () =>
      readAuthResponse(validConfig, "/api/auth/websocket-ticket", "POST", "ticket", async () =>
        makeErrorResponse(403, "403"),
      ),
    (error) => error instanceof WatcherError && error.code === "ticket_auth",
  );
  await NodeAssert.rejects(
    () =>
      readAuthResponse(validConfig, "/api/auth/session", "GET", "session", async () =>
        makeErrorResponse(503, "503"),
      ),
    (error) => error instanceof WatcherError && error.code === "session_http",
  );
  NodeAssert.deepEqual(cancelled, ["401", "403", "503"]);

  await NodeAssert.rejects(
    () =>
      readAuthResponse(validConfig, "/api/auth/session", "GET", "session", async () => {
        throw new Error("ECONNREFUSED");
      }),
    (error) => error instanceof WatcherError && error.code === "session_connection",
  );
  await NodeAssert.rejects(
    () =>
      readAuthResponse(
        validConfig,
        "/api/auth/session",
        "GET",
        "session",
        async () => new Response("not-json", { status: 200 }),
      ),
    (error) => error instanceof WatcherError && error.code === "session_payload",
  );
});

test("runWatcherStep resets cursor on snapshot_required and always pauses requests", async () => {
  const paused = [];
  const errors = [];
  const publisher = { setRequestsPaused: (value) => paused.push(value) };
  const logger = { log: () => {}, error: (message) => errors.push(message) };
  const state = { sequence: 42 };

  const transient = await runWatcherStep({
    connect: async () => {
      throw new WatcherError("session_connection");
    },
    state,
    publisher,
    logger,
  });
  NodeAssert.deepEqual(transient, { ok: false, reason: "session_connection" });
  NodeAssert.equal(state.sequence, 42);

  const reset = await runWatcherStep({
    connect: async () => {
      throw new WatcherError("snapshot_required");
    },
    state,
    publisher,
    logger,
  });
  NodeAssert.deepEqual(reset, { ok: false, reason: "snapshot_required" });
  NodeAssert.equal(state.sequence, undefined);

  const ended = await runWatcherStep({
    connect: async () => {},
    state,
    publisher,
    logger,
  });
  NodeAssert.deepEqual(ended, { ok: true });
  NodeAssert.deepEqual(paused, [true, true, true]);
  NodeAssert.equal(errors.length, 3);
});

test("runWatcherLoop reconnects with backoff until aborted", async () => {
  const controller = new AbortController();
  const sleeps = [];
  const sequences = [];
  const state = { sequence: 7 };
  const publisher = { setRequestsPaused: () => {} };
  const logger = { log: () => {}, error: () => {} };

  await runWatcherLoop({
    connect: async () => {
      sequences.push(state.sequence);
      if (sequences.length === 1) throw new WatcherError("snapshot_required");
      controller.abort();
    },
    state,
    publisher,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    signal: controller.signal,
    logger,
  });

  NodeAssert.deepEqual(sequences, [7, undefined]);
  NodeAssert.deepEqual(sleeps, [5000]);
});

test("finalReplyText takes the run's last non-empty assistant message", () => {
  const messages = [
    { role: "assistant", runId: "r1", text: "Earlier run" },
    { role: "user", runId: "r2", text: "Do it" },
    { role: "assistant", runId: "r2", text: "Working on it" },
    { role: "assistant", runId: "r2", text: "All done." },
    { role: "assistant", runId: "r2", text: "  " },
    { role: "assistant", runId: "r3", text: "Next run" },
  ];
  NodeAssert.equal(finalReplyText({ messages }, "r2"), "All done.");
  NodeAssert.equal(finalReplyText({ messages }, "missing"), null);
  NodeAssert.equal(finalReplyText(undefined, "r2"), null);
});

test("readFinalReply gives up on a stalled lookup and closes its subscription", async () => {
  let closed = false;
  const client = {
    "orchestration.subscribeThread": () =>
      Stream.never.pipe(Stream.ensuring(Effect.sync(() => (closed = true)))),
  };
  NodeAssert.equal(await readFinalReply(client, { threadId: "t", runId: "r" }, 10), null);
  NodeAssert.equal(closed, true);
});
