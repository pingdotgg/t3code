import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { classifyCommand, type HostMemory, type QueuedRun, runsToStart } from "./HeavyRunModel.ts";
import * as HeavyRunQueue from "./HeavyRunQueue.ts";
import { MacProcesses } from "./MacProcesses.ts";

const GiB = 1024 ** 3;

describe("classifyCommand", () => {
  it.each([
    ["vp test run --maxWorkers=2 secret/path.test.ts", "vp test"],
    ["vp run check:changed", "vp run check:changed"],
    ["vp run --filter @t3tools/marketing typecheck", "vp run typecheck"],
    ["vp env exec --node 26 -- vp test run a.test.ts", "vp test"],
    ["node /w/node_modules/vite-plus/bin/vp i", "vp i"],
    ["node --max-old-space-size=4096 /w/node_modules/typescript/bin/tsc --noEmit", "tsc"],
    ["node ../../scripts/api-test-runner.mjs --maxWorkers=2", "api-test-runner"],
    ["pnpm -C apps/web knip", "pnpm knip"],
    ["npm test -- --coverage=false", "npm test"],
    ["npx --yes vitest run", "vitest"],
    ["yarn", "yarn install"],
    ["/Users/me/.cargo/bin/cargo build --release", "cargo build"],
    ["python3 -m pytest -q", "pytest"],
    ["scip-typescript index", "scip-typescript"],
    ["make -j 8", "make"],
    ["./gradlew :app:assembleDebug", "gradlew :app:assembleDebug"],
    ["pnpm add -w serve", "pnpm add"],
    ["vp run test:server", "vp run test:server"],
  ])("queues %s", (command, label) => {
    expect(classifyCommand(command.split(" "))).toEqual({ kind: "heavy", label });
  });

  it("reads the command line npm writes over its first argument", () => {
    expect(classifyCommand(["npm run build", "", ""])).toEqual({
      kind: "heavy",
      label: "npm run build",
    });
  });

  it.each([
    "vp run dev --home-dir /tmp/x",
    "pnpm run test:watch",
    "vitest --watch",
    "tsc -w",
    "tsdown -w",
    "next dev",
    "vitest watch",
    "vp test watch",
    "webpack serve",
    "node /w/node_modules/.bin/oxlint --lsp",
    "tsgo --lsp --stdio",
    "npx knip --mcp",
    "node scripts/test-server.mjs",
    "make dev",
    "./gradlew bootRun",
    "mvn spring-boot:run",
  ])("lets %s and what it starts run", (command) => {
    expect(classifyCommand(command.split(" ")).kind).toBe("long-running");
  });

  it.each([
    "git status",
    "node server.js",
    "npm view knip",
    "vitest --help",
    "npx some-mcp",
    "rg test",
    "make deploy",
  ])("ignores %s", (command) => {
    expect(classifyCommand(command.split(" ")).kind).toBe("other");
  });
});

describe("runsToStart", () => {
  const memory = (availableGiB: number, pressured = false): HostMemory => ({
    totalBytes: 36 * GiB,
    availableBytes: availableGiB * GiB,
    pressured,
  });
  const running = (id: string, memoryBytes = 0): QueuedRun => ({
    id,
    runningSince: 0,
    queuedAt: 0,
    memoryBytes,
  });
  const waiting = (id: string, queuedAt: number): QueuedRun => ({
    id,
    runningSince: null,
    queuedAt,
    memoryBytes: 0,
  });
  const start = (runs: ReadonlyArray<QueuedRun>, host: HostMemory, now = 1_000, cores = 18) =>
    runsToStart({ now, cores, memory: host, runs, lastStartedAt: 0 });

  it("fills the places oldest first while memory lasts", () => {
    const queue = [waiting("late", 3), waiting("first", 1), waiting("second", 2)];
    expect(start([...queue, running("r")], memory(30))).toEqual(["first", "second"]);
    // 7.2 GiB stay free, and the running one may still grow by 4 GiB.
    expect(start([...queue, running("r")], memory(16))).toEqual(["first"]);
    expect(start([...queue, running("r")], memory(14))).toEqual([]);
    expect(start([...queue, running("r", 4 * GiB)], memory(14))).toEqual(["first"]);
  });

  it("starts nothing beside another run under memory pressure, but never leaves the queue stuck", () => {
    expect(start([waiting("a", 1), running("r")], memory(30, true))).toEqual([]);
    expect(start([waiting("a", 1), waiting("b", 2)], memory(1, true))).toEqual(["a"]);
  });

  it("starts one overdue run at a time, since the running one may wait for it", () => {
    const queue = [waiting("a", 0), waiting("b", 0), running("r")];
    expect(start(queue, memory(1), 10 * 60_000)).toEqual(["a"]);
  });
});

interface FakeProcess {
  readonly ppid: number;
  readonly command: string;
  readonly startedAtMicros: number;
  stopped: boolean;
}

const AGENT = 100;

const setup = Effect.fn(function* (options: { readonly enabled?: boolean } = {}) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-heavy-runs-" });
  const table = new Map<number, FakeProcess>();
  const sent: Array<{ readonly threadId: string; readonly text: string }> = [];
  const turn = { stopped: undefined as string | undefined };
  const signals = yield* Queue.unbounded<string>();
  const host = { pressured: true };
  const spawn = (pid: number, ppid: number, command: string) =>
    table.set(pid, { ppid, command, startedAtMicros: pid, stopped: false });
  spawn(AGENT, 1, "claude");
  const paused = () => [...table].filter(([, { stopped }]) => stopped).map(([pid]) => pid);

  const layer = HeavyRunQueue.layerWithThreads(
    Effect.succeed({
      notify: (note) => Effect.sync(() => void sent.push(note)).pipe(Effect.andThen(Effect.never)),
      stoppedTurn: () => Effect.sync(() => turn.stopped),
    }),
  ).pipe(
    Layer.provide(
      ServerSettingsService.layerTest({ heavyRunQueueEnabled: options.enabled ?? true }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.provide(
      Layer.succeed(AgentScope, {
        ...AgentScope.defaultValue(),
        processes: {
          roots: new Map([[AGENT, { agent: "claude", threadId: "thread-a", registeredAt: 1_000 }]]),
          register: () => () => {},
        },
      }),
    ),
    Layer.provide(
      Layer.succeed(
        MacProcesses,
        Effect.succeed({
          pids: () => [...table.keys()],
          info: (pid) => table.get(pid),
          launch: (pid) => ({ args: table.get(pid)?.command.split(" ") ?? [], value: undefined }),
          footprintBytes: () => 0,
          memory: () => ({ totalBytes: 36 * GiB, availableBytes: 30 * GiB, ...host }),
          signal: (pid, signal) => {
            const target = table.get(pid);
            if (target === undefined) return false;
            target.stopped = signal === "SIGSTOP";
            Queue.offerUnsafe(signals, `${signal} ${pid}`);
            return true;
          },
        }),
      ),
    ),
  );
  return { table, spawn, paused, sent, turn, signals, layer };
});

it.layer(NodeServices.layer)("HeavyRunQueue", (it) => {
  it.effect("pauses the second heavy command with its children and resumes it in turn", () =>
    Effect.gen(function* () {
      const { table, spawn, sent, signals, layer } = yield* setup();
      yield* Effect.gen(function* () {
        spawn(200, AGENT, "/bin/zsh -c x");
        spawn(201, 200, "vp test run");
        yield* TestClock.adjust("2 seconds");
        spawn(300, AGENT, "/bin/zsh -c y");
        spawn(301, 300, "vp run knip");
        spawn(302, 301, "node knip.js");
        // Not started by an agent.
        spawn(400, 1, "vp test run");
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.takeN(signals, 2)).toEqual(["SIGSTOP 301", "SIGSTOP 302"]);
        expect(sent).toEqual([]);

        yield* TestClock.adjust("60 seconds");
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ threadId: "thread-a" });
        expect(sent[0]!.text).toContain("`vp run knip`");
        expect(sent[0]!.text).toContain("`vp test` is running first");

        table.delete(201);
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.takeN(signals, 2)).toEqual(["SIGCONT 301", "SIGCONT 302"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("resumes what it paused when its shell gives up on it and when the server stops", () =>
    Effect.gen(function* () {
      const { table, spawn, paused, signals, layer } = yield* setup();
      yield* Effect.gen(function* () {
        spawn(201, AGENT, "vp test run");
        yield* TestClock.adjust("2 seconds");
        spawn(300, AGENT, "/bin/zsh -c y");
        spawn(301, 300, "vp run knip");
        spawn(303, AGENT, "cargo build");
        yield* TestClock.adjust("2 seconds");
        expect((yield* Queue.takeN(signals, 2)).toSorted()).toEqual(["SIGSTOP 301", "SIGSTOP 303"]);
        table.delete(300);
        table.set(301, { ...table.get(301)!, ppid: 1 });
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.take(signals)).toBe("SIGCONT 301");
        expect(paused()).toEqual([303]);
      }).pipe(Effect.provide(layer));
      expect(paused()).toEqual([]);
    }),
  );

  it.effect("pauses the subshells around a command, and pauses again what they resume", () =>
    Effect.gen(function* () {
      const { table, spawn, signals, layer } = yield* setup();
      yield* Effect.gen(function* () {
        spawn(201, AGENT, "vp test run");
        yield* TestClock.adjust("2 seconds");
        spawn(300, AGENT, "/bin/zsh -c y");
        spawn(301, 300, "/bin/zsh -c y");
        spawn(302, 301, "vp run knip");
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.takeN(signals, 2)).toEqual(["SIGSTOP 301", "SIGSTOP 302"]);
        table.get(302)!.stopped = false;
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.take(signals)).toBe("SIGSTOP 302");
        // The tool call's own shell is killed; the paused subshell cannot notice.
        table.delete(300);
        table.set(301, { ...table.get(301)!, ppid: 1 });
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.takeN(signals, 2)).toEqual(["SIGCONT 301", "SIGCONT 302"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("lets a waiting command receive the signal of a stopped turn, once", () =>
    Effect.gen(function* () {
      const { spawn, paused, turn, signals, layer } = yield* setup();
      yield* Effect.gen(function* () {
        spawn(201, AGENT, "vp test run");
        yield* TestClock.adjust("2 seconds");
        spawn(301, AGENT, "vp run knip");
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.take(signals)).toBe("SIGSTOP 301");
        turn.stopped = "run-1";
        yield* TestClock.adjust("4 seconds");
        expect(yield* Queue.take(signals)).toBe("SIGCONT 301");
        yield* TestClock.adjust("6 seconds");
        expect(yield* Queue.take(signals)).toBe("SIGSTOP 301");
        yield* TestClock.adjust("20 seconds");
        expect(paused()).toEqual([301]);
        expect(yield* Queue.size(signals)).toBe(0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does nothing while it is turned off", () =>
    Effect.gen(function* () {
      const { spawn, paused, layer } = yield* setup({ enabled: false });
      yield* Effect.gen(function* () {
        spawn(201, AGENT, "vp test run");
        spawn(202, AGENT, "vp run knip");
        yield* TestClock.adjust("5 seconds");
        expect(paused()).toEqual([]);
      }).pipe(Effect.provide(layer));
    }),
  );
});
