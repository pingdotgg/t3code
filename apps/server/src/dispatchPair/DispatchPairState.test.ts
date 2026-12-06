import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type DispatchPairNote,
  type DispatchPairSnapshot,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as DispatchPairState from "./DispatchPairState.ts";
import * as DispatchPairStore from "./DispatchPairStore.ts";

// The released minimum is a placeholder, so the version comparison is tested against its own.
vi.mock("./dpPairCli.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./dpPairCli.ts")>()),
  DISPATCH_PAIR_MIN_DP_VERSION: "2.5.0",
}));

const entry = (initiative: string, overrides: Record<string, unknown> = {}) => ({
  initiative,
  title: initiative,
  host: "rucode",
  environment_id: "env-1",
  parent_thread_id: "thread-live",
  dir: "/abs/checkout",
  generation: 3,
  state: "running",
  state_reason: "",
  lifecycle: "running",
  started_at: "",
  closed_at: "",
  start: {
    ceiling_usd: 200,
    driver_model: "sonnet",
    supervisor_model: "opus",
    permission_mode: "bypassPermissions",
    dir: "/abs/checkout",
    status: "",
    done: "",
    handoff: "",
  },
  progress: { wave: 2, waves_total: 4, parts_merged: 3, parts_total: 7, parts_running: 1 },
  spend: {
    total_usd: 84.2,
    ceiling_usd: 200,
    fraction: 0.421,
    near_ceiling: false,
    at_ceiling: false,
    cost_state: "final",
    waves_usd: 61,
    by_seat: { driver: 18.7, supervisor: 4.5 },
  },
  supervision: {
    paused: false,
    last_checkin_at: "",
    last_wake_at: "",
    next_digest_at: "",
    wake_pending: false,
  },
  restart: { seen_at: "", reconciled_at: "" },
  seats: [],
  attention: [],
  decisions: [],
  pending_intents: 0,
  updated_at: "2026-12-03T11:45:00Z",
  ...overrides,
});

const intentPair = (initiative: string, environment_id: string) => ({
  initiative,
  generation: 3,
  environment_id,
  parent_thread_id: "thread-live",
  state: "running",
  stage: "",
  intents: [],
});

const output = (stdout: string, code = 0, stderr = ""): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr,
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

interface Dp {
  entries: ReadonlyArray<ReturnType<typeof entry>>;
  intents: ReadonlyArray<ReturnType<typeof intentPair>>;
  failure: "none" | "spawn" | "state-exit" | "intents-exit";
  version: string;
}

const setup = Effect.fnUntraced(function* (
  options: { readonly missing?: boolean; readonly initiativesRoot?: string } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "dispatch-pair-state-" });
  const win32 = (yield* HostProcess.Platform) === "win32";
  if (!options.missing) {
    const command = path.join(home, win32 ? "dp.exe" : "dp");
    yield* fs.writeFileString(command, "");
    if (!win32) yield* fs.chmod(command, 0o755);
  }
  const dp: Dp = { entries: [], intents: [], failure: "none", version: "99.0.0" };
  const calls: ProcessRunner.ProcessRunInput[] = [];
  const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) => {
    calls.push(input);
    if (dp.failure === "spawn") {
      return Effect.fail(
        new ProcessRunner.ProcessSpawnError({
          command: "dp",
          argumentCount: input.args.length,
          cause: new Error("ENOENT"),
        }),
      );
    }
    const verb = input.args.slice(0, 2).join(" ");
    if (verb === "pair state") {
      return Effect.succeed(
        dp.failure === "state-exit"
          ? output("", 7, "dp: state is broken\n")
          : output(JSON.stringify({ v: 1, type: "pair-state", pairs: dp.entries })),
      );
    }
    if (verb === "pair intents") {
      return Effect.succeed(
        dp.failure === "intents-exit"
          ? output("", 7, "dp: intents are broken\n")
          : output(JSON.stringify({ v: 1, type: "pair-intents", pairs: dp.intents })),
      );
    }
    return Effect.succeed(output(JSON.stringify({ version: dp.version })));
  };
  const store = yield* DispatchPairStore.DispatchPairStore.pipe(
    Effect.provide(DispatchPairStore.layerMemory, { local: true }),
  );
  const threads: Record<string, { readonly deletedAt: string | null }> = {
    "thread-live": { deletedAt: null },
    "thread-deleted": { deletedAt: "2026-12-01T00:00:00Z" },
  };
  const { initiativesRoot } = options;
  const layer = (
    initiativesRoot === undefined
      ? DispatchPairState.layer
      : Layer.effect(
          DispatchPairState.DispatchPairState,
          DispatchPairState.make({ initiativesRoot }),
        )
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ProcessRunner.ProcessRunner, { run }),
        Layer.succeed(DispatchPairStore.DispatchPairStore, store),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          findThread: (threadId) => Effect.succeed((threads[threadId] ?? null) as never),
        }),
        Layer.succeed(HostProcess.HomeDirectory, home),
        Layer.succeed(HostProcess.Environment, { PATH: home }),
      ),
    ),
  );
  const state = yield* DispatchPairState.DispatchPairState.pipe(
    Effect.provide(layer, { local: true }),
  );
  return { dp, calls, store, state };
});

const slugs = (snapshot: DispatchPairSnapshot) => snapshot.pairs.map((pair) => pair.initiative);

const subscribe = Effect.fnUntraced(function* (changes: Stream.Stream<DispatchPairSnapshot>) {
  const seen = yield* Queue.unbounded<DispatchPairSnapshot>();
  const fiber = yield* changes.pipe(
    Stream.runForEach((snapshot) => Queue.offer(seen, snapshot)),
    Effect.forkScoped({ startImmediately: true }),
  );
  return { next: Queue.take(seen), stop: Fiber.interrupt(fiber) };
});

it.layer(NodeServices.layer)("DispatchPairState", (it) => {
  it.effect("reads pending intents and state and publishes this server's pairs by slug", () =>
    Effect.gen(function* () {
      const { dp, calls, state } = yield* setup();
      dp.entries = [
        entry("zeta"),
        entry("theirs", { environment_id: "env-2" }),
        entry("planned", { environment_id: "", lifecycle: "proposed" }),
        entry("gone", { environment_id: "", parent_thread_id: "thread-deleted" }),
        entry("foreign", { environment_id: "", parent_thread_id: "thread-unknown" }),
        entry("alpha"),
      ];
      dp.intents = [intentPair("alpha", "env-1"), intentPair("theirs", "env-2")];
      expect(yield* state.latest).toBeNull();

      const pass = yield* state.read;

      expect(calls.map((call) => call.args.join(" ")).toSorted()).toEqual([
        "pair intents --all --pending --json",
        "pair state --all --json",
      ]);
      expect(pass.snapshot.status).toBe("ready");
      expect(pass.snapshot.detail).toBe("");
      expect(slugs(pass.snapshot)).toEqual(["alpha", "planned", "zeta"]);
      expect(pass.snapshot.pairs[1]?.environmentId).toBeNull();
      expect(pass.entries.map((item) => item.initiative).toSorted()).toEqual([
        "alpha",
        "planned",
        "zeta",
      ]);
      expect(pass.pending.map((item) => item.initiative)).toEqual(["alpha"]);
      expect(yield* state.latest).toEqual(pass);
    }),
  );

  it.effect("runs dp against the initiatives root it was given", () =>
    Effect.gen(function* () {
      const { calls, state } = yield* setup({ initiativesRoot: "/abs/initiatives" });
      yield* state.read;
      expect(calls.map((call) => call.env?.DISPATCH_INITIATIVES_ROOT)).toEqual([
        "/abs/initiatives",
        "/abs/initiatives",
      ]);
    }),
  );

  it.effect("joins the store's not now and notes for the current generation only", () =>
    Effect.gen(function* () {
      const { dp, store, state } = yield* setup();
      const note: DispatchPairNote = {
        intentId: "notes-ux.g3.1",
        to: "driver",
        threadId: ThreadId.make("thread-driver"),
        messageId: MessageId.make("message-1"),
        from: "dp",
        kind: "deliver",
        body: "hello",
        stage: "accepted",
        at: "2026-12-03T12:00:00Z",
      };
      yield* store.upsertNote("notes-ux", 3, note);
      yield* store.setNotNow("notes-ux", 3, true);
      const shown = (overrides: Record<string, unknown>) =>
        Effect.suspend(() => {
          dp.entries = [entry("notes-ux", overrides)];
          return Effect.map(state.read, (pass) => pass.snapshot.pairs[0]);
        });

      expect(yield* shown({ lifecycle: "proposed" })).toMatchObject({
        notNow: true,
        notes: [note],
      });
      expect(yield* shown({ lifecycle: "running" })).toMatchObject({ notNow: false });
      expect(yield* shown({ lifecycle: "proposed", generation: 4 })).toMatchObject({
        notNow: false,
        notes: [],
      });
    }),
  );

  it.effect("keeps the last good pairs while dp cannot be spawned, then recovers", () =>
    Effect.gen(function* () {
      const { dp, state } = yield* setup();
      dp.entries = [entry("notes-ux")];
      dp.intents = [intentPair("notes-ux", "env-1")];
      const good = yield* state.read;

      dp.failure = "spawn";
      const lost = yield* state.read;
      expect(lost.snapshot.status).toBe("dp-missing");
      expect(lost.snapshot.pairs).toEqual(good.snapshot.pairs);
      expect(lost.entries).toEqual(good.entries);
      expect(lost.pending).toEqual([]);
      expect(yield* state.latest).toEqual(lost);

      dp.failure = "none";
      const back = yield* state.read;
      expect(back.snapshot.status).toBe("ready");
      expect(back.snapshot.detail).toBe("");
      expect(slugs(back.snapshot)).toEqual(["notes-ux"]);
    }),
  );

  it.effect("reports dp missing when there is no dp to run", () =>
    Effect.gen(function* () {
      const { state } = yield* setup({ missing: true });
      expect((yield* state.read).snapshot).toMatchObject({ status: "dp-missing", pairs: [] });
    }),
  );

  it.effect("reports unreadable with dp's message when either command fails", () =>
    Effect.gen(function* () {
      const { dp, state } = yield* setup();
      dp.entries = [entry("notes-ux")];
      yield* state.read;
      for (const [failure, detail] of [
        ["state-exit", "state is broken"],
        ["intents-exit", "intents are broken"],
      ] as const) {
        dp.failure = failure;
        const { snapshot } = yield* state.read;
        expect(snapshot).toMatchObject({ status: "unreadable", detail });
        expect(slugs(snapshot)).toEqual(["notes-ux"]);
      }
    }),
  );

  it.effect("reports a failing dp older than the minimum as incompatible", () =>
    Effect.gen(function* () {
      const { dp, state } = yield* setup();
      dp.failure = "state-exit";
      for (const [version, status] of [
        ["2.4.9", "dp-incompatible"],
        ["2.5.0", "unreadable"],
      ] as const) {
        dp.version = version;
        expect((yield* state.read).snapshot.status).toBe(status);
      }
    }),
  );

  it.effect("emits an unchanged snapshot once and gives a new subscriber the current one", () =>
    Effect.gen(function* () {
      const { dp, state } = yield* setup();
      dp.entries = [entry("first")];
      const early = yield* subscribe(state.changes);
      yield* state.read;
      expect(slugs(yield* early.next)).toEqual(["first"]);
      yield* state.read;
      dp.entries = [entry("second")];
      yield* state.read;
      expect(slugs(yield* early.next)).toEqual(["second"]);

      const late = yield* subscribe(state.changes);
      expect(slugs(yield* late.next)).toEqual(["second"]);
      yield* early.stop;
      yield* late.stop;
    }),
  );

  it.effect("emits one unreadable empty snapshot when unavailable", () =>
    Effect.gen(function* () {
      expect(yield* Stream.runCollect(DispatchPairState.unavailable.changes)).toEqual([
        { status: "unreadable", detail: "", pairs: [] },
      ]);
    }),
  );
});
