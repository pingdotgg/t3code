#!/usr/bin/env node
// One orchestrator thread delegating N child tasks through the real MCP path: fan-out, whether
// the parent stays responsive, stopping some children and then all of them, completion wakes and
// what it all costs the server. See docs/internals/16_performance-regressions.md.

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { run } from "../../scenarios/shell.ts";
import { describeFailure, round } from "../core/report.ts";
import {
  descendantsOf,
  freePort,
  machineLoad,
  MetricsError,
  nowMs,
  output,
  runAbRounds,
  watchMachine,
} from "../core/run.ts";
import {
  compareScale,
  failedChecks,
  latency,
  ScaleMetrics,
  summaryTable,
  superlinear,
  topFrames,
  type Check,
  type CpuProfileShape,
  spanSummary,
  type LoopDelay,
  type SpanWindow,
  type ScaleCase,
  type Wire,
} from "./report.ts";

/**
 * The MCP tools the control adapter uses. A checkout whose `task_cancel` advertises `taskIds`
 * (read from `tools/list` at runtime) lists and stops in bulk through it; older ones (main before
 * bulk control) loop over single-task calls.
 */
const CONTROL_TOOLS = {
  delegate: "delegate_task",
  status: "task_status",
  cancel: "task_cancel",
  threadList: "t3_thread_list",
  threadRead: "t3_thread_read",
  bulkInput: "taskIds",
  listLimit: 200,
  cancelLimit: 1_000,
} as const;

const PARENT_INSTANCE = ProviderInstanceId.make("benchParent");
const CHILD_INSTANCE = ProviderInstanceId.make("benchChild");
const PARENT_MODEL = "bench-parent";
const CHILD_MODEL = "bench-child";

/**
 * Children split into four classes by index, so at the snapshot some are finished, some are
 * part-way (k of m steps), some have not started a step, and some are held for the final stop.
 */
const CLASSES = ["done", "partway", "pending", "hold"] as const;
type ChildClass = (typeof CLASSES)[number];
const classOf = (index: number): ChildClass => CLASSES[index % CLASSES.length]!;

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeMetrics = Schema.encodeEffect(fromJsonStringPretty(ScaleMetrics));
const decodeMetrics = Schema.decodeUnknownEffect(Schema.fromJsonString(ScaleMetrics));
const LOOP_RESOLUTION_MS = 10;
const isMetricsError = Schema.is(MetricsError);

interface DelegateArgs {
  readonly task: string;
  readonly title: string;
  readonly target: { readonly providerInstanceId: string; readonly model: string };
}

interface Workload {
  readonly ns: ReadonlyArray<number>;
  readonly concurrency: number;
  readonly steps: number;
  readonly stepMs: number;
  readonly restart: boolean;
  /** `loop` forces single-task calls even where bulk `task_cancel` exists. */
  readonly control: "auto" | "loop";
  readonly profileDir: string | undefined;
  /** `T3_BENCH_TRACE_ALL`: every sqlite span traced, which costs CPU. */
  readonly traceAll: boolean;
  readonly traceParent: boolean;
  readonly workDir: string;
}

const workloadName = (workload: Workload) =>
  `n=${workload.ns.join(",")} c=${workload.concurrency} steps=${workload.steps} stepMs=${workload.stepMs}${workload.restart ? " restart" : ""}${workload.control === "loop" ? " control=loop" : ""}${workload.profileDir !== undefined ? " cpu-profile" : ""}${workload.traceAll ? " trace=all" : ""}${workload.traceParent ? " trace=parent" : ""}`;

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
const text = (value: unknown) => (typeof value === "string" ? value : null);

const inspect = Effect.fn("orchestrationScale.inspect")(function* (url: string) {
  const socket = yield* Socket.makeWebSocket(url);
  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  const pending = new Map<number, Deferred.Deferred<unknown, MetricsError>>();
  let nextId = 0;
  const decoder = new TextDecoder();
  yield* reader.pull.pipe(
    Effect.flatMap((frames) =>
      Effect.forEach(frames, (frame) =>
        decodeUnknownJson(typeof frame === "string" ? frame : decoder.decode(frame)).pipe(
          Effect.flatMap((raw) => {
            const message = record(raw);
            const waiting = typeof message.id === "number" ? pending.get(message.id) : undefined;
            if (waiting === undefined) return Effect.void;
            pending.delete(message.id as number);
            const error = record(message.error);
            return message.error === undefined
              ? Deferred.succeed(waiting, message.result)
              : Deferred.fail(
                  waiting,
                  new MetricsError({ message: `cdp: ${String(error.message)}` }),
                );
          }),
          Effect.ignore,
        ),
      ),
    ),
    Effect.forever,
    Effect.ignore,
    Effect.ensuring(
      Effect.suspend(() => {
        const waiting = [...pending.values()];
        pending.clear();
        return Effect.forEach(waiting, (answer) =>
          Deferred.fail(answer, new MetricsError({ message: "the inspector closed" })),
        );
      }),
    ),
    Effect.forkScoped,
  );
  const send = Effect.fn("orchestrationScale.cdp")(function* (method: string, params: object = {}) {
    const id = ++nextId;
    const answer = yield* Deferred.make<unknown, MetricsError>();
    pending.set(id, answer);
    yield* writer.write(encodeJson({ id, method, params }));
    return yield* Deferred.await(answer).pipe(
      Effect.timeoutOrElse({
        duration: Duration.minutes(5),
        orElse: () => new MetricsError({ message: `cdp ${method} never answered` }),
      }),
    );
  });
  const evaluate = (expression: string) =>
    send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }).pipe(
      Effect.map((result) => record(record(result).result).value),
    );
  return {
    loopStart: evaluate(`(async () => {
      const { monitorEventLoopDelay } = process.getBuiltinModule("node:perf_hooks");
      const bench = (globalThis.__t3OrchestrationScale ??= { delay: monitorEventLoopDelay({ resolution: ${LOOP_RESOLUTION_MS} }) });
      bench.delay.disable();
      bench.delay.reset();
      bench.delay.enable();
    })()`).pipe(Effect.asVoid),
    loopRead: evaluate(`(() => {
      const bench = globalThis.__t3OrchestrationScale;
      const ms = (ns) => Math.max(0, ns / 1e6 - ${LOOP_RESOLUTION_MS});
      return JSON.stringify({ p50Ms: ms(bench.delay.percentile(50)), p99Ms: ms(bench.delay.percentile(99)), maxMs: ms(bench.delay.max) });
    })()`).pipe(
      Effect.flatMap((value) => decodeUnknownJson(String(value))),
      Effect.map((value): LoopDelay => {
        const loop = record(value);
        return {
          p50Ms: round(Number(loop.p50Ms)),
          p99Ms: round(Number(loop.p99Ms)),
          maxMs: round(Number(loop.maxMs)),
        };
      }),
    ),
    heapAfterGc: Effect.gen(function* () {
      yield* send("HeapProfiler.collectGarbage");
      const usage = record(yield* send("Runtime.getHeapUsage"));
      return round(Number(usage.usedSize) / 1e6, 1);
    }),
    profileStart: Effect.gen(function* () {
      yield* send("Profiler.enable");
      yield* send("Profiler.setSamplingInterval", { interval: 1_000 });
      yield* send("Profiler.start");
    }),
    profileStop: send("Profiler.stop").pipe(
      Effect.map((result) => record(result).profile as CpuProfileShape),
    ),
  };
});

const procStat = Effect.fn("orchestrationScale.procStat")(function* (pid: number) {
  const fs = yield* FileSystem.FileSystem;
  const stat = (yield* fs.readFileString(`/proc/${pid}/stat`)).split(") ")[1]?.split(" ") ?? [];
  const status = yield* fs.readFileString(`/proc/${pid}/status`);
  const rssKB = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
  return { cpuSeconds: (Number(stat[11]) + Number(stat[12])) / 100, rssKB, ppid: Number(stat[1]) };
});

const cmdline = Effect.fn("orchestrationScale.cmdline")(function* (pid: number) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(`/proc/${pid}/cmdline`).pipe(Effect.orElseSucceed(() => ""));
});

/** Every live process whose command line names this run's copy of the child agent. */
const agentProcesses = Effect.fn("orchestrationScale.agentProcesses")(function* (
  agentPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const found: Array<{ pid: number; rssKB: number; ppid: number }> = [];
  for (const entry of yield* fs.readDirectory("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (!(yield* cmdline(pid)).includes(agentPath)) continue;
    const stat = yield* procStat(pid).pipe(Effect.option);
    if (Option.isSome(stat)) found.push({ pid, rssKB: stat.value.rssKB, ppid: stat.value.ppid });
  }
  return found;
});

interface CaseDir {
  readonly root: string;
  readonly project: string;
  readonly baseDir: string;
  readonly home: string;
  readonly control: string;
  readonly gates: string;
  readonly events: string;
  readonly childAgent: string;
  readonly parentAgent: string;
}

const prepareDir = Effect.fn("orchestrationScale.prepareDir")(function* (
  workDir: string,
  n: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const node = yield* HostProcess.ExecutablePath;
  yield* fs.makeDirectory(workDir, { recursive: true });
  const root = yield* fs.makeTempDirectory({ directory: workDir, prefix: `n${n}-` });
  const dir: CaseDir = {
    root,
    project: path.join(root, "project"),
    baseDir: path.join(root, "base"),
    home: path.join(root, "home"),
    control: path.join(root, "control"),
    gates: path.join(root, "gates"),
    events: path.join(root, "events.log"),
    // Copies with this run's path, so its processes are told apart from every other run's.
    childAgent: path.join(root, "child-agent.sh"),
    parentAgent: path.join(root, "parent-agent.ts"),
  };
  for (const directory of [
    dir.project,
    dir.home,
    dir.control,
    dir.gates,
    path.join(dir.baseDir, "userdata"),
  ]) {
    yield* fs.makeDirectory(directory, { recursive: true });
  }
  yield* fs.copyFile(path.join(import.meta.dirname, "child-agent.sh"), dir.childAgent);
  yield* fs.chmod(dir.childAgent, 0o755);
  yield* fs.copyFile(path.join(import.meta.dirname, "parent-agent.ts"), dir.parentAgent);
  yield* fs.writeFileString(dir.events, "");
  yield* fs.writeFileString(path.join(dir.project, "README.md"), "# orchestration scale\n");
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["add", "."],
    ["-c", "user.email=bench@t3.codes", "-c", "user.name=bench", "commit", "-qm", "init"],
  ]) {
    yield* run("git", args, {
      cwd: dir.project,
      env: {
        PATH: (yield* HostProcess.Environment).PATH,
        HOME: dir.home,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
  }
  const bash = Option.getOrElse(yield* output("sh", ["-c", "command -v bash"]), () => "/bin/bash");
  yield* fs.writeFileString(
    path.join(dir.baseDir, "userdata/settings.json"),
    encodeJson({
      providerInstances: {
        [PARENT_INSTANCE]: {
          driver: "acpRegistry",
          displayName: "Bench parent",
          config: {
            source: "local",
            commandPath: node,
            commandArgs: [dir.parentAgent, dir.control],
          },
        },
        [CHILD_INSTANCE]: {
          driver: "acpRegistry",
          displayName: "Bench child",
          config: {
            source: "local",
            commandPath: bash,
            commandArgs: [dir.childAgent, dir.events, dir.gates],
          },
        },
      },
    }),
  );
  return dir;
});

const startServer = Effect.fn("orchestrationScale.startServer")(function* (
  checkout: string,
  dir: CaseDir,
  stderrFile: string,
  keepTrace: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const http = yield* HttpClient.HttpClient;
  const node = yield* HostProcess.ExecutablePath;
  const hostEnvironment = yield* HostProcess.Environment;
  const serverDir = path.join(checkout, "apps/server");
  // The live install's port, host and home must never reach a benchmark server.
  // Nothing of a T3 install that launched this script (its port, home, service unit) may leak in.
  const dropped = new Set(["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CONFIG_DIR"]);
  const env: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(hostEnvironment).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined && !dropped.has(entry[0]) && !/^(T3(CODE)?|GIT)_/.test(entry[0]),
      ),
    ),
    HOME: dir.home,
    T3CODE_DEV_SEED: "0",
    T3CODE_TELEMETRY_ENABLED: "false",
    OTEL_SDK_DISABLED: "true",
    ...(hostEnvironment.T3_BENCH_PARENT_TRACE === undefined ? {} : { T3_BENCH_PARENT_TRACE: "1" }),
    // Below Info the trace keeps every fast sqlite span, which Info samples, so it counts every
    // statement and transaction; the extra spans cost CPU, so its timings are not comparable.
    ...(hostEnvironment.T3_BENCH_TRACE_ALL === undefined
      ? {}
      : { T3CODE_TRACE_MIN_LEVEL: "Debug" }),
    // Profiled runs keep every rotated trace file for the per-phase span summary.
    ...(keepTrace
      ? { T3CODE_TRACE_MAX_FILES: "100000", T3CODE_TRACE_MAX_BYTES: "4000000000" }
      : {}),
  };
  const port = yield* freePort;
  const started = yield* nowMs;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      node,
      [
        "--inspect=127.0.0.1:0",
        "src/bin.ts",
        "serve",
        "--base-dir",
        dir.baseDir,
        "--port",
        `${port}`,
        "--host",
        "127.0.0.1",
      ],
      {
        cwd: serverDir,
        env,
        extendEnv: false,
        forceKillAfter: Duration.seconds(10),
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      },
    ),
  );
  const pid = Number(child.pid);
  const stderr = yield* Ref.make("");
  const stderrReader = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Ref.update(stderr, (all) => all + chunk).pipe(
        Effect.andThen(fs.writeFileString(stderrFile, chunk, { flag: "a" }).pipe(Effect.ignore)),
      ),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
  let stopped = false;
  const stop = Effect.gen(function* () {
    if (stopped) return;
    stopped = true;
    const spawned = yield* descendantsOf(pid).pipe(Effect.orElseSucceed(() => []));
    yield* child
      .kill({ killSignal: "SIGTERM", forceKillAfter: Duration.seconds(10) })
      .pipe(Effect.timeout(Duration.seconds(15)), Effect.ignore);
    yield* child.exitCode.pipe(Effect.timeout(Duration.seconds(10)), Effect.ignore);
    // Only processes captured under the server's own pid; agents exit on their own at EOF.
    const alive = yield* Effect.filter(spawned, (each) => fs.exists(`/proc/${each}`));
    if (alive.length > 0) yield* output("kill", ["-9", ...alive.map(String)]);
    yield* Fiber.join(stderrReader).pipe(Effect.timeout(Duration.seconds(5)));
  }).pipe(Effect.ignore);
  yield* Effect.addFinalizer(() => stop);

  const exited = child.exitCode.pipe(
    Effect.catch((error) => Effect.succeed(String(error))),
    Effect.flatMap((code) =>
      Effect.flatMap(Ref.get(stderr), (all) =>
        Effect.fail(
          new MetricsError({ message: `server exited (${code}):\n${all.slice(-4_000)}` }),
        ),
      ),
    ),
  );
  const origin = `http://127.0.0.1:${port}`;
  yield* Effect.raceFirst(
    http.get(`${origin}/`).pipe(
      Effect.timeout(Duration.seconds(1)),
      Effect.retry({ schedule: Schedule.spaced(Duration.millis(100)), times: 3_000 }),
      Effect.mapError((cause) => new MetricsError({ message: "server never answered", cause })),
    ),
    exited,
  );
  yield* fs.exists(path.join(dir.baseDir, "userdata/server-runtime.json")).pipe(
    Effect.filterOrFail((recorded) => recorded),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(100)), times: 3_000 }),
    Effect.mapError(
      (cause) => new MetricsError({ message: "server never recorded its runtime state", cause }),
    ),
  );
  const readyMs = Math.round((yield* nowMs) - started);
  const inspectorUrl = /ws:\/\/127\.0\.0\.1:\d+\/[\w-]+/.exec(yield* Ref.get(stderr))?.[0];
  if (!inspectorUrl) return yield* new MetricsError({ message: "no inspector URL on stderr" });
  const cdp = yield* inspect(inspectorUrl);
  const cli = (args: ReadonlyArray<string>) =>
    run(node, ["src/bin.ts", ...args, "--base-dir", dir.baseDir], { cwd: serverDir, env });
  const token = (yield* cli(["auth", "session", "issue", "--token-only"])).stdout.trim();
  return { pid, origin, readyMs, cdp, token, stop, stderr: Ref.get(stderr) };
});
type Server = Effect.Success<ReturnType<typeof startServer>>;

const attachClient = Effect.fn("orchestrationScale.attachClient")(function* (
  server: Server,
  wire: { bytes: number; messages: number },
  onParentItem: (encoded: string) => Effect.Effect<unknown>,
) {
  const http = yield* HttpClient.HttpClient;
  const ticketBody = yield* http
    .execute(
      HttpClientRequest.post(`${server.origin}/api/auth/websocket-ticket`).pipe(
        HttpClientRequest.bearerToken(server.token),
      ),
    )
    .pipe(Effect.flatMap((response) => response.text));
  const ticket = String(record(yield* decodeUnknownJson(ticketBody)).ticket);
  const url = `${server.origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`;
  const counted = Layer.effect(
    Socket.Socket,
    Effect.map(Socket.makeWebSocket(url), (socket) =>
      Socket.make({
        reader: Effect.map(socket.reader, (reader) => ({
          ...reader,
          pull: Effect.tap(reader.pull, (frames) =>
            Effect.sync(() => {
              for (const frame of frames) {
                wire.messages++;
                wire.bytes +=
                  typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength;
              }
            }),
          ),
        })),
        writer: socket.writer,
      }),
    ),
  );
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(counted),
      Layer.provide(RpcSerialization.layerJson),
    ),
  );
  const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
  const clientId = `orchestration-scale-${yield* Random.nextIntBetween(0, 1_000_000_000)}`;
  const report = Effect.gen(function* () {
    yield* client["server.reportClientActivity"]({
      clientId,
      clientKind: "web",
      visible: true,
      focused: true,
      recentlyInteracted: true,
      appState: "active",
      scopes: [{ type: "provider-status" }],
      ttlMs: 45_000,
      observedAt: yield* DateTime.now,
    });
  }).pipe(Effect.timeout(Duration.seconds(30)), Effect.ignore);
  yield* report;
  yield* report.pipe(Effect.delay(Duration.seconds(20)), Effect.forever, Effect.forkScoped);
  const shellReady = yield* Deferred.make<void>();
  yield* client["orchestration.subscribeShell"]({
    requestCompletionMarker: true,
    omitIdleSubagents: true,
    omitOlderSettled: true,
    // The opt-ins packages/client-runtime/src/state/shell.ts sends, so bytes match the web app's.
    compactShell: true,
    compactIds: true,
    acceptShellDeltas: true,
  }).pipe(
    Stream.runForEach((item) =>
      item.kind === "synchronized" ? Deferred.succeed(shellReady, undefined) : Effect.void,
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
  yield* Deferred.await(shellReady).pipe(Effect.timeout(Duration.seconds(60)));
  const subscribeParent = (threadId: string) =>
    client["orchestration.subscribeThread"]({
      threadId: ThreadId.make(threadId),
      requestCompletionMarker: true,
      acceptBoundedSnapshot: true,
      acceptDeferredWork: true,
      acceptCompactTurnItems: true,
      acceptCompactIds: true,
      acceptDedupedBodies: true,
      // The rest of what packages/client-runtime/src/state/threads.ts sends.
      acceptDeferredTurns: true,
      acceptPrunedOffWindowMessages: true,
      acceptTextDeltas: true,
      acceptCompactItemBodies: true,
    }).pipe(
      Stream.runForEach((item) => onParentItem(encodeJson(item))),
      Effect.ignore,
      Effect.forkScoped,
    );
  return {
    rpc: client,
    subscribeParent,
    send: Effect.fn("orchestrationScale.send")(function* (threadId: string, body: string) {
      const id = `orchestration-scale-${yield* Random.nextIntBetween(0, 1_000_000_000)}`;
      return yield* client["orchestration.dispatchCommand"]({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId: ThreadId.make(threadId),
        messageId: MessageId.make(id),
        text: body,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });
    }),
  };
});

const CallResult = Schema.Struct({
  ms: Schema.Number,
  isError: Schema.Boolean,
  value: Schema.Unknown,
});
const PromptRecord = Schema.Struct({
  text: Schema.String,
  body: Schema.optional(Schema.String),
  receivedAt: Schema.Number,
  endedAt: Schema.NullOr(Schema.Number),
  stopReason: Schema.NullOr(Schema.String),
});
const decodePrompt = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      receivedAt: Schema.Number,
      wake: Schema.Boolean,
      sample: Schema.String,
      completed: Schema.Array(Schema.String),
    }),
  ),
);
const AgentState = Schema.Struct({
  holding: Schema.NullOr(Schema.String),
  hasEndpoint: Schema.Boolean,
  prompts: Schema.Array(PromptRecord),
});

const parentAgent = Effect.fn("orchestrationScale.parentAgent")(function* (dir: CaseDir) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const base = Effect.gen(function* () {
    const raw = record(
      yield* decodeUnknownJson(
        yield* fs.readFileString(path.join(dir.control, "parent-agent.json")),
      ),
    );
    return `http://127.0.0.1:${Number(raw.port)}`;
  }).pipe(
    Effect.mapError(
      (cause) => new MetricsError({ message: "the parent agent has not announced itself", cause }),
    ),
  );
  const request = Effect.fn("orchestrationScale.agentRequest")(
    function* (method: "GET" | "POST", route: string, body?: unknown) {
      const url = `${yield* base}${route}`;
      const response = yield* http.execute(
        method === "GET"
          ? HttpClientRequest.get(url)
          : HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body ?? {})),
      );
      const raw = yield* response.text;
      if (response.status >= 300) {
        return yield* new MetricsError({
          message: `parent agent ${route}: ${response.status} ${raw.slice(0, 500)}`,
        });
      }
      return yield* decodeUnknownJson(raw);
    },
    Effect.mapError((cause) =>
      isMetricsError(cause) ? cause : new MetricsError({ message: describeFailure(cause), cause }),
    ),
  );
  const state = request("GET", "/state").pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(AgentState)),
  );
  return {
    state,
    tools: request("GET", "/tools").pipe(
      Effect.map((value) => ({
        names: new Set((record(value).tools as ReadonlyArray<string> | undefined) ?? []),
        /** Each tool's input property names, from its advertised schema. */
        inputs: new Map(
          Object.entries(record(record(value).inputs)).map(
            ([name, keys]) => [name, new Set(keys as ReadonlyArray<string>)] as const,
          ),
        ),
      })),
    ),
    call: (name: string, args: unknown) =>
      request("POST", "/call", { name, arguments: args }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(CallResult)),
      ),
    release: request("POST", "/release").pipe(Effect.asVoid),
    /** Waits until a prompt containing `marker` is open and held, or has arrived. */
    awaitPrompt: (marker: string, held: boolean, timeoutMs: number) =>
      state.pipe(
        Effect.flatMap((current) => {
          const found = current.prompts.find((prompt) => prompt.text.includes(marker));
          return found !== undefined && (!held || current.holding !== null)
            ? Effect.succeed(found)
            : Effect.fail(
                new MetricsError({ message: `no ${held ? "held " : ""}prompt with ${marker}` }),
              );
        }),
        Effect.retry({
          schedule: Schedule.spaced(Duration.millis(50)),
          times: Math.ceil(timeoutMs / 50),
        }),
      ),
  };
});
type ParentAgent = Effect.Success<ReturnType<typeof parentAgent>>;

interface TaskView {
  readonly status: string | null;
  readonly summary: string | null;
}

const taskView = (value: unknown): TaskView => {
  const task = record(value);
  return {
    status: text(task.status),
    summary: text(task.summary) ?? text(task.latestTerminalSummary),
  };
};

interface TaskRow {
  readonly taskId: string;
  readonly title: string | null;
}

const makeControl = (
  agent: ParentAgent,
  tools: Effect.Success<ParentAgent["tools"]>,
  mode: Workload["control"],
) => {
  const bulk =
    mode === "auto" &&
    (tools.inputs.get(CONTROL_TOOLS.cancel)?.has(CONTROL_TOOLS.bulkInput) ?? false);
  const callOk = (name: string, args: unknown) =>
    agent.call(name, args).pipe(
      Effect.filterOrFail(
        (result) => !result.isError,
        (result) =>
          new MetricsError({ message: `${name}: ${encodeJson(result.value).slice(0, 400)}` }),
      ),
    );
  /** Failed stops by kind, so a log line can tell a stop race from a broken stop. */
  const failureTally = (failures: ReadonlyArray<unknown>) => {
    const tally: Record<string, number> = {};
    for (const failure of failures) {
      const encoded = encodeJson(failure);
      const code = /task_[a-z_]+|thread_[a-z_]+|[a-z]+_not_[a-z_]+/.exec(encoded)?.[0] ?? "other";
      const kind = encoded.includes("no interruptible child run")
        ? `${code}: no interruptible child run`
        : code;
      tally[kind] = (tally[kind] ?? 0) + 1;
    }
    return encodeJson(tally);
  };
  /** Failed stops in one bulk call: its `failed` rows plus any id it did not match; prints the first. */
  const bulkFailures = (
    result: { readonly isError: boolean; readonly value: unknown },
    expected: number,
  ) => {
    const value = record(result.value);
    const failed = (value.failed as ReadonlyArray<unknown> | undefined) ?? [];
    const count = result.isError
      ? expected
      : failed.length + Math.max(0, expected - Number(value.matched ?? 0));
    return count === 0
      ? Effect.succeed(0)
      : Console.error(
          `  bulk task_cancel: ${count} failed ${failureTally(result.isError ? [result.value] : failed)}, e.g. ${encodeJson(result.isError ? result.value : failed[0]).slice(0, 700)}`,
        ).pipe(Effect.as(count));
  };
  return {
    bulk,
    /** One entry per child: its task id and the latency of the call that created it. */
    delegate: (all: ReadonlyArray<DelegateArgs>, concurrency: number) =>
      Effect.forEach(
        all,
        (args) =>
          agent.call(CONTROL_TOOLS.delegate, args).pipe(
            Effect.map((result) => {
              const taskId = result.isError ? null : text(record(result.value).taskId);
              return {
                ms: result.ms,
                taskId,
                completed: record(result.value).status === "completed",
                error: taskId === null ? encodeJson(result.value).slice(0, 400) : null,
              };
            }),
            Effect.catch((error) =>
              Effect.succeed({
                ms: Number.NaN,
                error: error.message,
                taskId: null,
                completed: false,
              }),
            ),
          ),
        { concurrency },
      ),
    /** Every task row on the parent through `task_cancel` `list: true`, page by page. */
    list: Effect.fn("orchestrationScale.listTasks")(function* (status?: string) {
      const rows: TaskRow[] = [];
      let counts: Record<string, unknown> = {};
      let cursor: number | null = 0;
      while (cursor !== null) {
        const result = record(
          (yield* callOk(CONTROL_TOOLS.cancel, {
            list: true,
            limit: CONTROL_TOOLS.listLimit,
            ...(cursor > 0 ? { cursor } : {}),
            ...(status === undefined ? {} : { status }),
          })).value,
        );
        counts = record(result.counts);
        for (const task of (result.tasks as ReadonlyArray<unknown> | undefined) ?? []) {
          const row = record(task);
          rows.push({
            taskId: String(row.taskId),
            title: text(row.title),
          });
        }
        cursor = typeof result.nextCursor === "number" ? result.nextCursor : null;
      }
      return { rows, counts };
    }),
    statuses: (taskIds: ReadonlyArray<string>, concurrency: number) =>
      Effect.forEach(
        taskIds,
        (taskId) =>
          agent
            .call(CONTROL_TOOLS.status, { taskId })
            .pipe(
              Effect.map(
                (result) =>
                  [
                    taskId,
                    result.isError
                      ? { status: `error ${encodeJson(result.value).slice(0, 200)}`, summary: null }
                      : taskView(result.value),
                  ] as const,
              ),
            ),
        { concurrency },
      ).pipe(Effect.map((entries) => new Map(entries))),
    /** Stops these tasks: one `taskIds` call per 1000 where bulk exists, else one call each. */
    cancel: (taskIds: ReadonlyArray<string>, concurrency: number) => {
      if (bulk) {
        const chunks: string[][] = [];
        for (let index = 0; index < taskIds.length; index += CONTROL_TOOLS.cancelLimit) {
          chunks.push(taskIds.slice(index, index + CONTROL_TOOLS.cancelLimit));
        }
        return Effect.forEach(chunks, (chunk) =>
          agent
            .call(CONTROL_TOOLS.cancel, { taskIds: chunk, reason: "orchestration-scale stop" })
            .pipe(Effect.flatMap((result) => bulkFailures(result, chunk.length))),
        ).pipe(Effect.map((errors) => errors.reduce<number>((sum, value) => sum + value, 0)));
      }
      return Effect.forEach(
        taskIds,
        (taskId) =>
          agent
            .call(CONTROL_TOOLS.cancel, { taskId, reason: "orchestration-scale stop" })
            .pipe(Effect.map((result) => (result.isError ? [result.value] : []))),
        { concurrency },
      ).pipe(
        Effect.flatMap((results) => {
          const failures = results.flat();
          return failures.length === 0
            ? Effect.succeed(0)
            : Console.error(
                `  task_cancel loop: ${failures.length} failed ${failureTally(failures)}, e.g. ${encodeJson(failures[0]).slice(0, 700)}`,
              ).pipe(Effect.as(failures.length));
        }),
      );
    },
    threadList: agent.call(CONTROL_TOOLS.threadList, { limit: 50 }),
    threadRead: (threadId: string) => agent.call(CONTROL_TOOLS.threadRead, { threadId, limit: 20 }),
  };
};

interface ChildState {
  started: number | null;
  steps: number;
  waiting: boolean;
  end: "done" | "cancelled" | null;
  endedAt: number | null;
}

const makeEvents = (file: string) => {
  const children = new Map<number, ChildState>();
  const counts = { continuations: 0 };
  let offset = 0;
  let partial = "";
  const refresh = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const all = yield* fs.readFileString(file);
    const fresh = partial + all.slice(offset);
    offset = all.length;
    const lines = fresh.split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      const [at, id, event, detail] = line.split(" ");
      if (id === "continuation") counts.continuations++;
      const index = Number(id);
      if (!Number.isInteger(index)) continue;
      const child = children.get(index) ?? {
        started: null,
        steps: 0,
        waiting: false,
        end: null,
        endedAt: null,
      };
      children.set(index, child);
      const ms = Number(at) * 1000;
      if (event === "start") child.started = ms;
      else if (event === "step") {
        child.steps = Number(detail);
        child.waiting = false;
      } else if (event === "waiting") child.waiting = true;
      else if (event === "end") {
        child.end = detail === "done" ? "done" : "cancelled";
        child.endedAt = ms;
        child.waiting = false;
      }
    }
    return children;
  }).pipe(Effect.orElseSucceed(() => children));
  /** Polls until `ready` holds for the children, or fails after `timeoutMs`. */
  const until = Effect.fn("orchestrationScale.until")(function* (
    ready: (children: ReadonlyMap<number, ChildState>) => boolean,
    label: string,
    timeoutMs: number,
  ) {
    const started = yield* nowMs;
    while (true) {
      if (ready(yield* refresh)) return Math.round((yield* nowMs) - started);
      if ((yield* nowMs) - started > timeoutMs) {
        return yield* new MetricsError({
          message: `timed out after ${timeoutMs} ms waiting for ${label}`,
        });
      }
      yield* Effect.sleep(Duration.millis(50));
    }
  });
  return { children, counts, refresh, until };
};

const ACTIVE_RUN = ["preparing", "queued", "starting", "running", "waiting"];

const database = (dir: CaseDir) => {
  const filename = `${dir.baseDir}/userdata/statev2.sqlite`;
  const query = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    effect.pipe(
      Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })),
      Effect.mapError(
        (cause) => new MetricsError({ message: `database: ${describeFailure(cause)}`, cause }),
      ),
    );
  return {
    /** Each thread's latest run status. */
    latestRuns: query(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ thread_id: string; status: string; ordinal: number }>`
          SELECT thread_id, status, ordinal FROM orchestration_v2_projection_runs`;
        const latest = new Map<string, { status: string; ordinal: number }>();
        for (const row of rows) {
          const known = latest.get(row.thread_id);
          if (known === undefined || row.ordinal > known.ordinal) {
            latest.set(row.thread_id, { status: row.status, ordinal: Number(row.ordinal) });
          }
        }
        return new Map([...latest].map(([thread, { status }]) => [thread, status]));
      }),
    ),
    activeRuns: (excludeThread: string) =>
      query(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [row] = yield* sql<{ n: number }>`
            SELECT COUNT(*) AS n FROM orchestration_v2_projection_runs
            WHERE thread_id != ${excludeThread} AND status IN ${sql.in(ACTIVE_RUN)}`;
          return Number(row?.n ?? 0);
        }),
      ),
    /** Threads other than `excludeThread` with a run queued or running. */
    activeRunThreads: (excludeThread: string) =>
      query(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ thread_id: string }>`
            SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs
            WHERE thread_id != ${excludeThread} AND status IN ${sql.in(ACTIVE_RUN)}`;
          return new Set(rows.map((row) => row.thread_id));
        }),
      ),
    openTaskIds: (threadId: string) =>
      query(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ subagent_id: string }>`
            SELECT subagent_id FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${threadId} AND status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')`;
          return new Set(rows.map((row) => row.subagent_id));
        }),
      ),
    parentActive: (threadId: string, includeDeliveries = false) =>
      query(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ n: number }>`
            SELECT COUNT(*) AS n FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND status IN ${sql.in(ACTIVE_RUN)}
            ${
              includeDeliveries
                ? sql`UNION ALL SELECT COUNT(*) AS n FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND (status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
                OR completion_delivery_state IN ('pending', 'claimed'))`
                : sql``
            }`;
          return rows.reduce((count, row) => count + Number(row.n), 0);
        }),
      ),
    eventRows: query(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM orchestration_events`;
        return Number(row?.n ?? 0);
      }),
    ),
    sizeMB: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let bytes = 0;
      for (const suffix of ["", "-wal", "-shm"]) {
        const info = yield* fs.stat(`${filename}${suffix}`).pipe(Effect.option);
        if (Option.isSome(info)) bytes += Number(info.value.size);
      }
      return round(bytes / 1e6, 1);
    }),
  };
};

const ERROR_LINE = /\b(level=error|level=fatal|ERROR|FATAL|Unhandled|uncaught|\[defect\]|Defect)\b/;

const runCase = Effect.fn("orchestrationScale.runCase")(function* (
  checkout: string,
  workload: Workload,
  n: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* prepareDir(workload.workDir, n);
  yield* Effect.addFinalizer(() =>
    // Gates open so any agent still waiting ends; then the state goes.
    Effect.forEach(CLASSES, (gate) =>
      fs.writeFileString(path.join(dir.gates, `release-${gate}`), "").pipe(Effect.ignore),
    ).pipe(
      Effect.andThen(
        fs
          .remove(dir.root, { recursive: true })
          .pipe(Effect.retry({ times: 10, schedule: Schedule.spaced("500 millis") })),
      ),
      Effect.ignore,
    ),
  );
  const stderrFile = path.join(dir.root, "server.stderr.log");
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail = "") => {
    checks.push({ name, ok, detail });
    return Console.error(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  };
  const machine = yield* watchMachine;
  yield* Console.error(`N=${n}: starting a server in ${dir.root}`);
  const serverScope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(serverScope, Exit.void));
  let server = yield* startServer(
    checkout,
    dir,
    stderrFile,
    workload.profileDir !== undefined,
  ).pipe(Scope.provide(serverScope));
  const db = database(dir);
  const events = makeEvents(dir.events);
  const wire = { bytes: 0, messages: 0 };
  const marker = `u${yield* Random.nextIntBetween(0, 1e9)}`;
  const replyAt = yield* Deferred.make<number>();
  const onParentItem = (encoded: string) =>
    encoded.includes(`pong ${marker}`) ? Deferred.complete(replyAt, nowMs) : Effect.void;

  // Resource sampling for the whole case.
  const samples = {
    rssPeakKB: 0,
    fdsPeak: 0,
    agentsPeak: 0,
    agentRssKB: null as number | null,
    rssBeforeKB: 0,
  };
  const sampleOnce = Effect.gen(function* () {
    const stat = yield* procStat(server.pid);
    samples.rssPeakKB = Math.max(samples.rssPeakKB, stat.rssKB);
    const fds = (yield* fs
      .readDirectory(`/proc/${server.pid}/fd`)
      .pipe(Effect.orElseSucceed(() => []))).length;
    samples.fdsPeak = Math.max(samples.fdsPeak, fds);
    const agents = yield* agentProcesses(dir.childAgent);
    if (agents.length >= samples.agentsPeak && agents.length > 0) {
      samples.agentsPeak = agents.length;
      const sorted = agents.map((agent) => agent.rssKB).toSorted((a, b) => a - b);
      samples.agentRssKB = sorted[Math.floor(sorted.length / 2)]!;
    }
    return stat;
  }).pipe(Effect.ignore);
  yield* sampleOnce.pipe(Effect.delay(Duration.seconds(1)), Effect.forever, Effect.forkScoped);
  // Read `server` per sample: a restart replaces it.
  const cpuNow = Effect.suspend(() => procStat(server.pid)).pipe(
    Effect.map((stat) => stat.cpuSeconds),
    Effect.orElseSucceed(() => 0),
  );
  const cpuStart = yield* cpuNow;

  // A phase: loop delay, client bytes and server CPU between its start and end.
  const windows: SpanWindow[] = [];
  const phase = Effect.fn("orchestrationScale.phase")(function* <A, E, R>(
    name: string,
    body: Effect.Effect<A, E, R>,
    profile?: boolean,
  ) {
    const fromMs = yield* Clock.currentTimeMillis;
    const wireStart: Wire = { ...wire };
    const cpu = yield* cpuNow;
    yield* server.cdp.loopStart;
    if (profile === true && workload.profileDir !== undefined) yield* server.cdp.profileStart;
    const result = yield* body;
    windows.push({ name, fromMs, toMs: yield* Clock.currentTimeMillis });
    const loop = yield* server.cdp.loopRead.pipe(Effect.option);
    if (profile === true && workload.profileDir !== undefined) {
      const cpuProfile = yield* server.cdp.profileStop;
      yield* fs.makeDirectory(workload.profileDir, { recursive: true });
      const file = path.join(workload.profileDir, `n${n}-${name}.cpuprofile`);
      yield* fs.writeFileString(file, encodeJson(cpuProfile));
      const top = topFrames(cpuProfile);
      yield* fs.writeFileString(file.replace(/\.cpuprofile$/, ".top.json"), encodeJson(top));
      yield* Console.error(`  profile ${file} (${top.measuredMs} ms sampled); top self frames:`);
      for (const frame of top.self.slice(0, 8))
        yield* Console.error(`    ${frame.pct}% ${frame.name}`);
    }
    return {
      result,
      phase: {
        loop: Option.getOrNull(loop),
        wire: {
          bytes: wire.bytes - wireStart.bytes,
          messages: wire.messages - wireStart.messages,
        },
        cpuSeconds: round((yield* cpuNow) - cpu, 2),
      },
    };
  });

  const clientScope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(clientScope, Exit.void));
  let client = yield* attachClient(server, wire, onParentItem).pipe(Scope.provide(clientScope));

  // Project and parent thread, made the way the web app does.
  const api = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: server.origin });
  const projectId = ProjectId.make(`orchestration-scale-${yield* Random.nextIntBetween(0, 1e9)}`);
  yield* api.projects
    .mutate({
      headers: { authorization: `Bearer ${server.token}` },
      payload: {
        type: "project.create",
        commandId: CommandId.make(`project-${projectId}`),
        projectId,
        title: "orchestration-scale",
        workspaceRoot: dir.project,
      },
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new MetricsError({ message: `project.create: ${describeFailure(cause)}`, cause }),
      ),
    );
  const parentThread = `orchestration-scale-parent-${yield* Random.nextIntBetween(0, 1e9)}`;
  yield* client.rpc["orchestration.dispatchCommand"]({
    type: "thread.create",
    commandId: CommandId.make(`create-${parentThread}`),
    threadId: ThreadId.make(parentThread),
    projectId,
    title: "Orchestrator",
    createdBy: "user",
    creationSource: "web",
    modelSelection: { instanceId: PARENT_INSTANCE, model: PARENT_MODEL },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  yield* client.subscribeParent(parentThread);
  const agent = yield* parentAgent(dir);
  const promptLog = fs
    .readFileString(`${dir.control}/prompts.ndjson`)
    .pipe(
      Effect.flatMap((log) => Effect.forEach(log.trim().split("\n"), (line) => decodePrompt(line))),
    );
  const holdTurn = Effect.fn("orchestrationScale.holdTurn")(function* (label: string) {
    const marker = `[[hold]] ${label}-${yield* Random.nextIntBetween(0, 1e9)}`;
    const sent = yield* nowMs;
    // Until the parent agent's first probe finishes, its model may not be advertised yet.
    yield* client
      .send(parentThread, marker)
      .pipe(Effect.retry({ schedule: Schedule.spaced(Duration.millis(500)), times: 120 }));
    yield* agent.awaitPrompt(marker, true, 600_000);
    return Math.round((yield* nowMs) - sent);
  });
  yield* holdTurn("fanout");
  const tools = yield* agent.tools;
  const control = makeControl(agent, tools, workload.control);
  // The child provider advertises its model only once its first ACP probe finished.
  yield* agent.call("orchestrator_capabilities", { search: CHILD_MODEL }).pipe(
    Effect.filterOrFail((result) => encodeJson(result.value).includes(`"${CHILD_MODEL}"`)),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(500)), times: 240 }),
    Effect.mapError(
      (cause) =>
        new MetricsError({ message: `${CHILD_INSTANCE} never advertised ${CHILD_MODEL}`, cause }),
    ),
  );
  yield* Console.error(
    `  ${tools.names.size} MCP tools; control: ${control.bulk ? "bulk task_cancel (list, taskIds)" : "single-task loop"}`,
  );
  samples.rssBeforeKB = (yield* procStat(server.pid)).rssKB;

  // 1. Fan-out.
  const directives: DelegateArgs[] = Array.from({ length: n }, (_, index) => {
    const kind = classOf(index);
    const k =
      kind === "done" ? workload.steps : kind === "partway" ? Math.floor(workload.steps / 2) : 0;
    return {
      task: `bench-child id=${index} steps=${workload.steps} k=${k} gate=${kind} step_ms=${workload.stepMs}`,
      title: `Bench child ${index}`,
      target: { providerInstanceId: CHILD_INSTANCE, model: CHILD_MODEL },
    };
  });
  const snapshotReady = (children: ReadonlyMap<number, ChildState>) =>
    children.size === n &&
    [...children].every(([index, child]) => {
      const kind = classOf(index);
      if (kind === "done") return child.end === "done";
      return child.waiting;
    });
  const fanoutTimeout = 120_000 + n * 600;
  const fanout = yield* phase(
    "fanout",
    Effect.gen(function* () {
      const started = yield* nowMs;
      const results = yield* control.delegate(directives, workload.concurrency);
      const wallMs = Math.round((yield* nowMs) - started);
      const allRunning = yield* events
        .until(
          (children) =>
            children.size === n && [...children.values()].every((child) => child.started !== null),
          `${n} children to start`,
          fanoutTimeout,
        )
        .pipe(Effect.option);
      const allRunningMs = Option.isSome(allRunning) ? Math.round((yield* nowMs) - started) : null;
      const snapshot = yield* events
        .until(snapshotReady, "the snapshot state", fanoutTimeout)
        .pipe(Effect.option);
      const snapshotMs = Option.isSome(snapshot) ? Math.round((yield* nowMs) - started) : null;
      return { results, wallMs, allRunningMs, snapshotMs };
    }),
    true,
  );
  const taskIds = fanout.result.results.map((result) => result.taskId);
  const errors = fanout.result.results.filter((result) => result.error !== null);
  yield* check("every delegate_task call succeeded", errors.length === 0, errors[0]?.error ?? "");
  yield* check(
    "every child started",
    fanout.result.allRunningMs !== null,
    `${[...events.children.values()].filter((child) => child.started !== null).length} of ${n}`,
  );
  yield* check(
    "snapshot reached (done / part-way / not started)",
    fanout.result.snapshotMs !== null,
  );
  const idsOf = (kind: ChildClass) =>
    taskIds.flatMap((taskId, index) =>
      taskId !== null && classOf(index) === kind ? [taskId] : [],
    );
  const indexOf = new Map(
    taskIds.flatMap((taskId, index) => (taskId === null ? [] : [[taskId, index] as const])),
  );

  // 2. The parent while children run.
  const samplesPerCall = 20;
  const holdIds = idsOf("hold");
  const responsive = yield* phase(
    "responsive",
    Effect.gen(function* () {
      const statusMs: number[] = [];
      const listMs: number[] = [];
      const readMs: number[] = [];
      // A tool error answers fast, so it is counted apart from the latency samples.
      let failedProbes = 0;
      const sample = (
        into: number[],
        result: { readonly ms: number; readonly isError: boolean },
      ) => {
        if (result.isError) failedProbes++;
        else into.push(result.ms);
      };
      for (let index = 0; index < samplesPerCall; index++) {
        // Only held tasks: reading a finished task marks its result delivered and drops its wake.
        const taskId = holdIds[index % Math.max(1, holdIds.length)];
        if (taskId !== undefined)
          sample(statusMs, yield* agent.call(CONTROL_TOOLS.status, { taskId }));
        sample(listMs, yield* control.threadList);
        sample(readMs, yield* control.threadRead(parentThread));
      }
      // A user message while every child is open: the parent's turn ends, wakes queue behind it.
      yield* agent.release;
      const sent = yield* nowMs;
      const sentWall = yield* Clock.currentTimeMillis;
      yield* client.send(parentThread, `[[reply:${marker}]] are you there?`);
      const timeout = 120_000 + n * 500;
      const [prompt, reply] = yield* Effect.all(
        [
          agent.awaitPrompt(`[[reply:${marker}]]`, false, timeout).pipe(Effect.option),
          Deferred.await(replyAt).pipe(Effect.timeoutOption(Duration.millis(timeout))),
        ],
        { concurrency: 2 },
      );
      const userToTurnMs = Option.isSome(prompt)
        ? Math.max(0, prompt.value.receivedAt - sentWall)
        : null;
      const userToReplyMs = Option.isSome(reply) ? Math.round(reply.value - sent) : null;
      const wakesBeforeUser = (yield* promptLog).filter(
        (entry) =>
          entry.wake &&
          entry.receivedAt >= sentWall &&
          (Option.isNone(prompt) || entry.receivedAt < prompt.value.receivedAt),
      ).length;
      return {
        statusMs,
        listMs,
        readMs,
        failedProbes,
        userToTurnMs,
        userToReplyMs,
        wakesBeforeUser,
      };
    }),
  );
  yield* check(
    "every responsiveness probe succeeded",
    responsive.result.failedProbes === 0,
    `${responsive.result.failedProbes} failed`,
  );
  yield* check(
    "parent answered a user message while children ran",
    responsive.result.userToReplyMs !== null,
  );

  // 3. Stop only the part-way children.
  const partwayIds = idsOf("partway");
  const partwayIndexes = new Set(partwayIds.map((taskId) => indexOf.get(taskId)!));
  const stopTimeout = 60_000 + n * 300;
  const stopDeadline = (elapsed: number, targets: number) =>
    Effect.timeoutOrElse({
      duration: Duration.millis(Math.max(0, stopTimeout - elapsed)),
      orElse: () =>
        new MetricsError({ message: `MCP stop of ${targets} tasks exceeded ${stopTimeout} ms` }),
    });
  const controlTurnMs = yield* holdTurn("control");
  const stopPartial = yield* phase(
    "stopPartial",
    Effect.gen(function* () {
      const started = yield* nowMs;
      // With bulk control the agent's way: list the open tasks, pick by title, stop by ids.
      let targets: ReadonlyArray<string> = partwayIds;
      let listMs: number | null = null;
      if (control.bulk) {
        const listed = yield* control.list("open").pipe(stopDeadline(0, partwayIds.length));
        listMs = Math.round((yield* nowMs) - started);
        targets = listed.rows.flatMap((row) => {
          const index = Number(/Bench child (\d+)$/.exec(row.title ?? "")?.[1]);
          return Number.isInteger(index) && classOf(index) === "partway" ? [row.taskId] : [];
        });
      }
      const cancelErrors = yield* control
        .cancel(targets, workload.concurrency)
        .pipe(stopDeadline((yield* nowMs) - started, targets.length));
      const requestMs = Math.round((yield* nowMs) - started);
      const stopped = yield* events
        .until(
          (children) => [...partwayIndexes].every((index) => children.get(index)?.end != null),
          "part-way children to stop",
          stopTimeout,
        )
        .pipe(Effect.option);
      const stoppedMs = Option.isSome(stopped) ? Math.round((yield* nowMs) - started) : null;
      return { cancelErrors, requestMs, stoppedMs, listMs, picked: targets.length };
    }),
  );
  yield* check(
    "stop requests for part-way children succeeded",
    stopPartial.result.cancelErrors === 0,
    `${stopPartial.result.cancelErrors} failed`,
  );
  yield* check(
    "the task list showed every part-way child",
    stopPartial.result.picked === partwayIds.length,
    `${stopPartial.result.picked} of ${partwayIds.length}`,
  );
  yield* events.refresh;
  const wrongly = [...events.children].filter(
    ([index, child]) => !partwayIndexes.has(index) && child.end === "cancelled",
  );
  yield* check(
    "only part-way children stopped",
    wrongly.length === 0,
    wrongly.length ? `${wrongly.length} others stopped, e.g. ${wrongly[0]![0]}` : "",
  );
  const partwayNotCancelled = [...partwayIndexes].filter(
    (index) => events.children.get(index)?.end !== "cancelled",
  );
  yield* check(
    "every part-way child stopped mid-turn",
    partwayNotCancelled.length === 0,
    partwayNotCancelled.length ? `${partwayNotCancelled.length} did not` : "",
  );
  const stillOpen = [...events.children].filter(
    ([index, child]) =>
      (classOf(index) === "pending" || classOf(index) === "hold") && child.end !== null,
  );
  yield* check(
    "not-started children still open after the partial stop",
    stillOpen.length === 0,
    `${stillOpen.length} ended`,
  );
  // The rest keep running: the not-started ones are released and must finish.
  const releasedAt = yield* nowMs;
  yield* fs.writeFileString(path.join(dir.gates, "release-pending"), "");
  const restFinished = yield* events
    .until(
      (children) =>
        [...children]
          .filter(([index]) => classOf(index) === "pending")
          .every(([, child]) => child.end === "done"),
      "released children to finish",
      stopTimeout,
    )
    .pipe(Effect.option);
  const restFinishedMs = Option.isSome(restFinished)
    ? Math.round((yield* nowMs) - releasedAt)
    : null;
  yield* check("children released after the partial stop finished", restFinishedMs !== null);

  // 7 (optional). Restart with the held children open.
  let restart: ScaleCase["restart"];
  // Only a child open at the restart may resume there and complete.
  const openAtRestart = new Set<number>();
  let cpuBeforeRestart = 0;
  let stderrBeforeRestart = "";
  if (workload.restart) {
    yield* agent.release;
    yield* Console.error("  restarting the server with open tasks");
    yield* events.refresh;
    taskIds.forEach((taskId, index) => {
      if (taskId !== null && events.children.get(index)?.end == null) openAtRestart.add(index);
    });
    const openBefore = yield* db.activeRuns(parentThread);
    const openThreads = yield* db.activeRunThreads(parentThread);
    yield* Scope.close(clientScope, Exit.void);
    cpuBeforeRestart = (yield* cpuNow) - cpuStart;
    yield* server.stop;
    stderrBeforeRestart = yield* server.stderr;
    const restartScope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(restartScope, Exit.void));
    server = yield* startServer(checkout, dir, stderrFile, workload.profileDir !== undefined).pipe(
      Scope.provide(restartScope),
    );
    const recoveredStart = yield* nowMs;
    // A bench child's continuation ends its turn at once, so a thread open at restart has
    // recovered once nothing on it is queued or running, whether it resumed or ended.
    const stuckThreads = db
      .activeRunThreads(parentThread)
      .pipe(Effect.map((active) => [...openThreads].filter((thread) => active.has(thread))));
    const recovered = yield* stuckThreads.pipe(
      Effect.filterOrFail((stuck) => stuck.length === 0),
      Effect.retry({ schedule: Schedule.spaced(Duration.millis(200)), times: 600 }),
      Effect.option,
    );
    const recoveredMs = Option.isSome(recovered)
      ? Math.round((yield* nowMs) - recoveredStart)
      : null;
    const nextScope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(nextScope, Exit.void));
    client = yield* attachClient(server, wire, onParentItem).pipe(Scope.provide(nextScope));
    yield* client.subscribeParent(parentThread);
    restart = {
      readyMs: server.readyMs,
      recoveredMs,
      activeRunsAfter: yield* db.activeRuns(parentThread),
    };
    const stuck = Option.isSome(recovered) ? 0 : (yield* stuckThreads).length;
    yield* check(
      "every task open at restart resumed or ended",
      Option.isSome(recovered),
      `${openBefore} open before, ${stuck} of ${openThreads.size} threads still active`,
    );
    yield* holdTurn("after-restart");
  }

  // 4. Stop all.
  const openAfterRestart = workload.restart ? yield* db.openTaskIds(parentThread) : undefined;
  const remaining = taskIds.filter(
    (taskId, index): taskId is string =>
      taskId !== null && (openAfterRestart?.has(taskId) ?? events.children.get(index)?.end == null),
  );
  const holdIndexes = new Set(remaining.map((taskId) => indexOf.get(taskId)!));
  const stopAll = yield* phase(
    "stopAll",
    Effect.gen(function* () {
      const started = yield* nowMs;
      // The ids, not `all: true`: a child whose turn ended but whose run the server has not
      // settled is still open there, and a Stop then ends it interrupted, by design.
      const cancelErrors = yield* control
        .cancel(remaining, workload.concurrency)
        .pipe(stopDeadline(0, remaining.length));
      const requestMs = Math.round((yield* nowMs) - started);
      const since = Effect.map(nowMs, (now) => Math.round(now - started));
      // After a restart the held agents died with the old server, so only the database can tell.
      const stopped = workload.restart
        ? Effect.succeed(null)
        : events
            .until(
              (children) => [...holdIndexes].every((index) => children.get(index)?.end != null),
              "every open child to stop",
              stopTimeout,
            )
            .pipe(
              Effect.andThen(since),
              Effect.orElseSucceed(() => null),
            );
      const quiet = db.activeRuns(parentThread).pipe(
        Effect.filterOrFail((active) => active === 0),
        Effect.retry({
          schedule: Schedule.spaced(Duration.millis(100)),
          times: Math.ceil(stopTimeout / 100),
        }),
        Effect.andThen(since),
        Effect.orElseSucceed(() => null),
      );
      const [stoppedMs, quietMs] = yield* Effect.all([stopped, quiet], { concurrency: 2 });
      return { cancelErrors, requestMs, stoppedMs, quietMs };
    }),
    true,
  );
  yield* check(
    "stop-all requests succeeded",
    stopAll.result.cancelErrors === 0,
    `${stopAll.result.cancelErrors} failed`,
  );
  if (!workload.restart) {
    yield* events.refresh;
    const unstopped = [...holdIndexes].filter(
      (index) => events.children.get(index)?.end !== "cancelled",
    );
    yield* check(
      "every held child's agent reported the stop",
      unstopped.length === 0,
      unstopped.length ? `${unstopped.length} did not, e.g. ${unstopped[0]}` : "",
    );
  }
  const activeRunsAfter = yield* db.activeRuns(parentThread);
  yield* check(
    "no child run left queued or running",
    activeRunsAfter === 0,
    `${activeRunsAfter} active`,
  );
  // Agents may stay warm for their next turn; ones outside the server's tree are orphans.
  yield* Effect.sleep(Duration.seconds(5));
  const tree = new Set(yield* descendantsOf(server.pid).pipe(Effect.orElseSucceed(() => [])));
  const agentsAfter = yield* agentProcesses(dir.childAgent);
  const orphans = agentsAfter.filter((each) => !tree.has(each.pid));
  yield* check(
    "no orphaned child agent processes",
    orphans.length === 0,
    `${orphans.length} outside the server tree, ${agentsAfter.length} alive`,
  );

  // 5. Completion wakes: release the control turn and let queued wakes drain.
  yield* agent.release;
  yield* db.parentActive(parentThread).pipe(
    Effect.filterOrFail((active) => active === 0),
    Effect.retry({
      schedule: Schedule.spaced(Duration.millis(200)),
      times: Math.ceil(stopTimeout / 200),
    }),
    Effect.ignore,
  );
  yield* Effect.sleep(Duration.seconds(3));
  // Continuations after a restart are only in the log; nothing above read it since.
  yield* events.refresh;
  const wakeTurns = (yield* promptLog).filter((entry) => entry.wake).length;

  // A terminal task_status acknowledges its delivery, even while a continuation is retrying.
  yield* db.parentActive(parentThread, true).pipe(
    Effect.filterOrFail((active) => active === 0),
    Effect.retry({
      schedule: Schedule.spaced(Duration.millis(200)),
      times: Math.ceil(stopTimeout / 200),
    }),
    Effect.mapError(
      (cause) =>
        new MetricsError({
          message: "Parent deliveries did not drain before the status sweep",
          cause,
        }),
    ),
  );
  const received = new Set((yield* promptLog).flatMap((entry) => entry.completed));
  for (const result of fanout.result.results) {
    if (result.completed && result.taskId !== null) received.add(result.taskId);
  }
  const completions = new Set<string>();
  // A full sweep, from a turn of its own: every finished child keeps its result, every stopped
  // one says so.
  yield* holdTurn("sweep");
  // The same sweep as task list pages, beside the one task_status call per task below.
  let listSweepMs: number | null = null;
  if (control.bulk) {
    const listStart = yield* nowMs;
    const listed = yield* control
      .list()
      .pipe(Effect.timeout(Duration.millis(stopTimeout)), Effect.option);
    listSweepMs = Option.isSome(listed) ? Math.round((yield* nowMs) - listStart) : null;
    const rows = Option.isSome(listed) ? listed.value.rows : [];
    const listedIds = new Set(rows.map((row) => row.taskId));
    const open = Option.isSome(listed) ? Number(listed.value.counts.open ?? -1) : -1;
    yield* check(
      "the task list sweep finishes within budget with every task, none open",
      rows.length === indexOf.size &&
        listedIds.size === rows.length &&
        rows.every((row) => indexOf.has(row.taskId)) &&
        open === 0,
      `${listedIds.size} distinct ids in ${rows.length} rows for ${indexOf.size} tasks, ${open} open`,
    );
  }
  const sweepStart = yield* nowMs;
  const views = yield* control
    .statuses(
      taskIds.filter((taskId): taskId is string => taskId !== null),
      workload.concurrency,
    )
    .pipe(Effect.timeout(Duration.millis(stopTimeout)), Effect.option);
  const statusSweepMs = Option.isSome(views) ? Math.round((yield* nowMs) - sweepStart) : null;
  if (Option.isSome(views)) {
    const lost: string[] = [];
    const wrongStatus: string[] = [];
    for (const [taskId, view] of views.value) {
      const index = indexOf.get(taskId)!;
      const finished = events.children.get(index)?.end === "done";
      if (finished && !(view.summary ?? "").includes(`bench-child ${index} done`))
        lost.push(`${index}:${view.status}`);
      // A stopped task reads "interrupted" on main; either word means it stopped.
      const expected = finished ? "completed" : "cancelled";
      const resumed =
        openAtRestart.has(index) &&
        view.status === "completed" &&
        view.summary?.includes("bench-child continuation.") === true;
      if (finished || resumed) completions.add(taskId);
      if (
        view.status !== expected &&
        !(expected === "cancelled" && view.status === "interrupted") &&
        !resumed
      ) {
        wrongStatus.push(`${index}:${view.status}≠${expected}`);
      }
    }
    const missing = [...completions].filter((id) => !received.has(id));
    yield* check(
      "the parent received every completed task before the sweep",
      missing.length === 0,
      missing.length === 0
        ? `${completions.size} of ${completions.size}`
        : `${missing.length} missing, including indexes ${missing
            .slice(0, 5)
            .map((id) => indexOf.get(id))
            .join(", ")}`,
    );
    yield* check("no finished child's result lost", lost.length === 0, lost.slice(0, 5).join(", "));
    yield* check(
      "every task reports its final status",
      wrongStatus.length === 0,
      wrongStatus.slice(0, 5).join(", "),
    );
  } else {
    yield* check("status sweep completed within budget", false);
  }
  yield* agent.release;
  yield* db.parentActive(parentThread).pipe(
    Effect.filterOrFail((active) => active === 0),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(100)), times: 300 }),
    Effect.ignore,
  );
  // Wakes that reached the parent after the drain window above, or behind the sweep turn.
  yield* Effect.sleep(Duration.seconds(10));
  const wakes = (yield* promptLog).filter((entry) => entry.wake);
  const lateWakeTurns = wakes.length - wakeTurns;
  const wakeSample = wakes[0]?.sample ?? null;
  const runs = yield* db.latestRuns;
  yield* check(
    "the database holds every child's run",
    runs.size >= n + 1,
    `${runs.size} threads with runs`,
  );

  if (workload.profileDir !== undefined) {
    const logs = path.join(dir.baseDir, "userdata/logs");
    const traces = (yield* fs.readDirectory(logs)).filter((name) =>
      name.startsWith("server.trace.ndjson"),
    );
    const summary = spanSummary(windows);
    const kept = path.join(workload.profileDir, `n${n}-traces`);
    yield* fs.makeDirectory(kept, { recursive: true });
    for (const name of traces) {
      summary.addFile(yield* fs.readFileString(path.join(logs, name)));
      // Kept for the span tools; the case's state goes when it ends.
      yield* fs.copyFile(path.join(logs, name), path.join(kept, name));
    }
    const file = path.join(workload.profileDir, `n${n}-spans.json`);
    yield* fs.writeFileString(file, encodeJson(summary.result()));
    yield* Console.error(`  span summary per phase: ${file}`);
  }

  // 6. Resources.
  const stderr = stderrBeforeRestart + (yield* server.stderr);
  const errorLines = stderr.split("\n").filter((line) => ERROR_LINE.test(line));
  const stuckRuns = [...runs.values()].filter((status) => ACTIVE_RUN.includes(status)).length;
  const endStat = yield* procStat(server.pid);
  const result: ScaleCase = {
    n,
    concurrency: workload.concurrency,
    control: { cancel: control.bulk ? "bulk" : "loop" },
    fanout: {
      call: latency(
        fanout.result.results
          .filter((each) => each.error === null)
          .map((each) => each.ms)
          .filter(Number.isFinite),
      ),
      errors: errors.length,
      firstError: errors[0]?.error ?? null,
      wallMs: fanout.result.wallMs,
      allRunningMs: fanout.result.allRunningMs,
      snapshotMs: fanout.result.snapshotMs,
      phase: fanout.phase,
    },
    responsive: {
      taskStatus: latency(responsive.result.statusMs),
      threadList: latency(responsive.result.listMs),
      threadRead: latency(responsive.result.readMs),
      userToTurnMs: responsive.result.userToTurnMs,
      userToReplyMs: responsive.result.userToReplyMs,
      wakesBeforeUser: responsive.result.wakesBeforeUser,
      phase: responsive.phase,
    },
    stopPartial: {
      targets: partwayIds.length,
      requestMs: stopPartial.result.requestMs,
      listMs: stopPartial.result.listMs,
      stoppedMs: stopPartial.result.stoppedMs,
      controlTurnMs,
      restFinishedMs,
      phase: stopPartial.phase,
    },
    stopAll: {
      targets: remaining.length,
      requestMs: stopAll.result.requestMs,
      stoppedMs: stopAll.result.stoppedMs,
      quietMs: stopAll.result.quietMs,
      activeRunsAfter,
      agentProcessesAfter: agentsAfter.length,
      orphanProcesses: orphans.length,
      phase: stopAll.phase,
    },
    statusSweepMs,
    listSweepMs,
    wakes: { completions: completions.size, wakeTurns, lateWakeTurns, wakeSample },
    resources: {
      rssPeakMB: Math.round(samples.rssPeakKB / 1024),
      rssEndMB: Math.round(endStat.rssKB / 1024),
      heapAfterGcMB: Option.getOrNull(yield* server.cdp.heapAfterGc.pipe(Effect.option)),
      cpuSeconds: round(endStat.cpuSeconds + (workload.restart ? cpuBeforeRestart : -cpuStart), 1),
      fdsPeak: samples.fdsPeak,
      agentProcessesPeak: samples.agentsPeak,
      agentRssKB: samples.agentRssKB,
      serverKBPerChild: round(Math.max(0, samples.rssPeakKB - samples.rssBeforeKB) / n, 1),
      eventRows: yield* db.eventRows,
      dbMB: yield* db.sizeMB,
      errorLines: errorLines.length,
      errorSample: errorLines.slice(0, 5).map((line) => line.slice(0, 300)),
      stuckRuns,
    },
    ...(restart === undefined
      ? {}
      : { restart: { ...restart, continuations: events.counts.continuations } }),
    checks,
    machine: yield* machine,
  };
  yield* check(
    "no error lines in the server log",
    errorLines.length === 0,
    errorLines[0]?.slice(0, 200) ?? "",
  );
  yield* check("no stuck runs", stuckRuns === 0, `${stuckRuns}`);
  return { ...result, checks };
}, Effect.scoped);

export const runOnce = Effect.fn("orchestrationScale.runOnce")(function* (
  checkout: string,
  workload: Workload,
) {
  const cases = yield* Effect.forEach(workload.ns, (n) => runCase(checkout, workload, n));
  return { cases };
});

const metaFor = Effect.fn("orchestrationScale.metaFor")(function* (
  checkout: string,
  workload: Workload,
) {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const node = yield* HostProcess.ExecutablePath;
  if (platform !== "linux") {
    return yield* new MetricsError({
      message: "orchestration-scale reads /proc and runs on Linux only.",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(`${checkout}/apps/server/src/bin.ts`))) {
    return yield* new MetricsError({ message: `${checkout} has no apps/server/src/bin.ts` });
  }
  return {
    platform: `${platform}-${architecture}`,
    cpus: Option.getOrNull(Option.map(yield* output("getconf", ["_NPROCESSORS_ONLN"]), Number)),
    node: Option.getOrNull(yield* output(node, ["--version"])),
    commit: yield* run("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: checkout,
      env: { PATH: (yield* HostProcess.Environment).PATH },
    }).pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.orElseSucceed(() => null),
    ),
    workload: workloadName(workload),
    loadBefore: yield* machineLoad,
    measuredAt: DateTime.formatIso(yield* DateTime.now),
  };
});

const writeMetrics = Effect.fn("orchestrationScale.writeMetrics")(function* (
  out: Option.Option<string>,
  metrics: ScaleMetrics,
) {
  const fs = yield* FileSystem.FileSystem;
  const json = yield* encodeMetrics(metrics);
  if (Option.isNone(out)) return yield* Console.log(json);
  yield* fs.writeFileString(`${out.value}.tmp`, `${json}\n`);
  yield* fs.rename(`${out.value}.tmp`, out.value);
});

const printSummary = Effect.fn("orchestrationScale.printSummary")(function* (
  metrics: ScaleMetrics,
) {
  const cases = metrics.runs.flatMap((each) => each.cases);
  yield* Console.error(summaryTable(cases));
  for (const run of metrics.runs) {
    for (const flag of superlinear(run.cases)) yield* Console.error(`Superlinear: ${flag}`);
  }
  const failed = failedChecks(metrics);
  if (failed.length)
    return yield* new MetricsError({ message: `Failed checks: ${failed.join("\n")}` });
});

const report = Effect.fn("orchestrationScale.report")(function* (
  before: ScaleMetrics,
  after: ScaleMetrics,
  threshold: number,
) {
  const result = compareScale(before, after, threshold);
  if ("mismatch" in result) return yield* new MetricsError({ message: result.mismatch });
  yield* Console.log(result.table);
  for (const warning of result.warnings) yield* Console.error(`Warning: ${warning}`);
  if (result.noisy.length) yield* Console.error(`Moved, but not gated: ${result.noisy.join(", ")}`);
  if (result.improved.length) yield* Console.error(`Better: ${result.improved.join(", ")}`);
  if (result.regressed.length === 0) return;
  yield* Console.error(`Worse: ${result.regressed.join(", ")}`);
  yield* Effect.sync(() => {
    process.exitCode = 1;
  });
});

const workloadFlags = {
  n: Flag.String("n").pipe(
    Flag.withDescription("Children per case, comma separated; each case gets a fresh server."),
    Flag.withDefault("10,100"),
  ),
  concurrency: Flag.Int("concurrency").pipe(
    Flag.withSchema(PositiveInt),
    Flag.withDescription("delegate_task and task_cancel calls in flight at once; 1 is sequential."),
    Flag.withDefault(16),
  ),
  steps: Flag.Int("steps").pipe(
    Flag.withSchema(PositiveInt),
    Flag.withDescription("Steps each child emits."),
    Flag.withDefault(6),
  ),
  stepMs: Flag.Int("step-ms").pipe(
    Flag.withSchema(PositiveInt),
    Flag.withDescription("Milliseconds between steps."),
    Flag.withDefault(100),
  ),
  restart: Flag.Boolean("restart").pipe(
    Flag.withDescription(
      "Restart the server with tasks open before stopping all, and measure its recovery.",
    ),
    Flag.withDefault(false),
  ),
  control: Flag.Literals("control", ["auto", "loop"]).pipe(
    Flag.withDescription(
      "auto: bulk task_cancel (list, taskIds) where the checkout has it. loop: one task_cancel per task everywhere, for 1000 calls vs 1.",
    ),
    Flag.withDefault("auto" as const),
  ),
  workDir: Flag.String("work-dir").pipe(
    Flag.withDescription(
      "Where each case's server state lives; removed after the case. Default: the OS temp dir.",
    ),
    Flag.optional,
  ),
};
type WorkloadFlags = {
  readonly n: string;
  readonly concurrency: number;
  readonly steps: number;
  readonly stepMs: number;
  readonly restart: boolean;
  readonly control: "auto" | "loop";
  readonly workDir: Option.Option<string>;
};

const toWorkload = Effect.fn("orchestrationScale.toWorkload")(function* (
  flags: WorkloadFlags,
  profileDir: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ns = flags.n.split(",").map((value) => Number(value.trim()));
  if (ns.some((value) => !Number.isInteger(value) || value < 4)) {
    return yield* new MetricsError({
      message: "--n takes whole numbers of at least 4, comma separated",
    });
  }
  // A repeated N would put two samples of one run into that N's comparison.
  if (new Set(ns).size !== ns.length) {
    return yield* new MetricsError({ message: "--n takes each child count once" });
  }
  const workDir = Option.isSome(flags.workDir)
    ? path.resolve(flags.workDir.value)
    : yield* fs.makeTempDirectoryScoped({ prefix: "orchestration-scale-" });
  return {
    ns,
    concurrency: flags.concurrency,
    steps: Math.max(2, flags.steps),
    stepMs: flags.stepMs,
    restart: flags.restart,
    control: flags.control,
    profileDir,
    traceAll: (yield* HostProcess.Environment).T3_BENCH_TRACE_ALL !== undefined,
    traceParent: (yield* HostProcess.Environment).T3_BENCH_PARENT_TRACE !== undefined,
    workDir,
  } satisfies Workload;
});

const thresholdFlag = Flag.Int("threshold").pipe(
  Flag.withDescription("Percent a metric must move, past its noise floor, to count."),
  Flag.withDefault(10),
);

const runCommand = Command.make(
  "run",
  {
    ...workloadFlags,
    out: Flag.String("out").pipe(Flag.withDescription("JSON file to write."), Flag.optional),
    checkout: Flag.String("checkout").pipe(
      Flag.withDescription(
        "Checkout whose server to measure, with dependencies installed. Default: this one.",
      ),
      Flag.optional,
    ),
    repeat: Flag.Int("repeat").pipe(
      Flag.withSchema(PositiveInt),
      Flag.withDescription("Runs to record in one file."),
      Flag.withDefault(1),
    ),
    cpuProfile: Flag.Boolean("cpu-profile").pipe(
      Flag.withDescription(
        "Save the server's CPU profile of the fan-out and stop-all phases beside --out (<out>-profiles/), with their top frames.",
      ),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("orchestrationScale.run")(function* (input) {
    const path = yield* Path.Path;
    const checkout = Option.getOrElse(input.checkout, () =>
      path.resolve(import.meta.dirname, "../../.."),
    );
    const profileDir = input.cpuProfile
      ? Option.match(input.out, {
          onNone: () => path.resolve("orchestration-scale-profiles"),
          onSome: (out) => `${path.resolve(out).replace(/\.json$/, "")}-profiles`,
        })
      : undefined;
    const workload = yield* toWorkload(input, profileDir);
    const meta = yield* metaFor(checkout, workload);
    const runs = [];
    for (let index = 0; index < input.repeat; index++) {
      const runWorkload =
        profileDir !== undefined && input.repeat > 1
          ? { ...workload, profileDir: path.join(profileDir, `run-${index + 1}`) }
          : workload;
      runs.push(yield* runOnce(checkout, runWorkload));
      if (Option.isSome(input.out) || runs.length === input.repeat) {
        yield* writeMetrics(input.out, { meta: { ...meta, loadAfter: yield* machineLoad }, runs });
      }
    }
    yield* printSummary({ meta, runs });
  }, Effect.scoped),
).pipe(Command.withDescription("Measure one checkout's server at each N and write the results."));

const abCommand = Command.make(
  "ab",
  {
    ...workloadFlags,
    checkoutA: Argument.String("checkout-a").pipe(Argument.withDescription("Baseline checkout.")),
    checkoutB: Argument.String("checkout-b").pipe(Argument.withDescription("Candidate checkout.")),
    rounds: Flag.Int("rounds").pipe(
      Flag.withSchema(PositiveInt),
      Flag.withDescription("Rounds; each runs A and B once, alternating which goes first."),
      Flag.withDefault(3),
    ),
    outDir: Flag.String("out-dir").pipe(
      Flag.withDescription("Directory for a.json and b.json."),
      Flag.withDefault("orchestration-scale-ab"),
    ),
    threshold: thresholdFlag,
  },
  Effect.fn("orchestrationScale.ab")(function* (input) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const outDir = path.resolve(input.outDir);
    yield* fs.makeDirectory(outDir, { recursive: true });
    const workload = yield* toWorkload(input, undefined);
    const checkouts = [path.resolve(input.checkoutA), path.resolve(input.checkoutB)] as const;
    const metas = [
      yield* metaFor(checkouts[0], workload),
      yield* metaFor(checkouts[1], workload),
    ] as const;
    const saved = yield* runAbRounds({
      rounds: input.rounds,
      outDir,
      runSide: (side) => runOnce(checkouts[side], workload),
      save: Effect.fn("orchestrationScale.abSave")(function* (side, runs) {
        const file: ScaleMetrics = {
          meta: { ...(side === 0 ? metas[0] : metas[1]), loadAfter: yield* machineLoad },
          runs: [...runs],
        };
        yield* writeMetrics(Option.some(path.join(outDir, side === 0 ? "a.json" : "b.json")), file);
        return file;
      }),
    });
    yield* report(saved[0], saved[1], input.threshold);
  }, Effect.scoped),
).pipe(
  Command.withDescription(
    "Run two checkouts alternately on this machine and compare them. The harness and both agents come from this script, so either checkout can predate it.",
  ),
);

const compareCommand = Command.make(
  "compare",
  {
    before: Argument.String("before").pipe(Argument.withDescription("Baseline JSON.")),
    after: Argument.String("after").pipe(Argument.withDescription("Candidate JSON.")),
    threshold: thresholdFlag,
  },
  Effect.fn("orchestrationScale.compare")(function* (input) {
    const fs = yield* FileSystem.FileSystem;
    const read = (file: string) => fs.readFileString(file).pipe(Effect.flatMap(decodeMetrics));
    const before = yield* read(input.before);
    const after = yield* read(input.after);
    yield* printSummary(after);
    yield* report(before, after, input.threshold);
  }),
).pipe(
  Command.withDescription(
    "Markdown table of two result files, lower is better. With 2+ runs a side, a metric counts only when the 95% bootstrap interval of the median difference clears the threshold and its floor. Refuses files with different workloads. Exits 1 on a regression.",
  ),
);

const orchestrationScaleCommand = Command.make("orchestration-scale").pipe(
  Command.withDescription(
    `One orchestrator thread delegates N child tasks through T3 Code's real MCP endpoint, on a server with its own state and port. No model tokens: the parent is a scripted ACP agent (parent-agent.ts) that calls the MCP tools it was handed when the harness says so, and each child is a bash ACP agent (child-agent.sh, a few MB) whose length the task sets. Children split four ways: done, part-way (k of m steps), not started, held.

Each case (one per --n) measures, in order:
  fanout      N delegate_task calls, --concurrency at once: call p50/p95/p99/max, wall time, time until every child agent got its prompt and until the snapshot (done / part-way / waiting).
  responsive  While children run: task_status, t3_thread_list and t3_thread_read latency from the parent; a user message's time to reach the parent and to show its reply on a client, behind any queued completion wakes; loop delay.
  stopPartial Stop only the part-way children (with bulk control: list the open tasks, pick them by title, stop by ids): request and stopped time, that no other child stopped, then the not-started ones are released and must finish with their results.
  stopAll     Stop every open child: request, stopped and quiet time (no active run in the database), runs left active, child agent processes left and orphans outside the server's tree.
  wakes       Wake turns the parent ran against children that finished on their own; fewer means wakes coalesced.
  resources   Server RSS, heap after GC, CPU, open fds, agent processes and their RSS, event rows, database size, error lines in the server log, stuck runs.
  restart     With --restart: the server restarts with held tasks open before stop-all; ready and recovery time.
Every phase also records server loop delay and the bytes and messages a web-like client (shell plus the parent thread) received. Correctness checks print as they run and land in the file.

The control adapter reads tools/list: where task_cancel advertises \`taskIds\`, stops go through it in bulk (\`list: true\`, then \`taskIds\`) and the final sweep also times the task list; elsewhere, or with --control loop, it calls task_cancel once per task. Delegation and the per-task result check always use delegate_task and task_status.

On a clean Ubuntu VM after \`vp i\`:
  systemd-run --user --scope -p MemoryMax=12G node scripts/metrics/orchestration/orchestration-scale.ts run --n 10,100,1000 --cpu-profile --out orchestration-scale.json
A/B two checkouts on one machine (alternating rounds), then compare:
  node scripts/metrics/orchestration/orchestration-scale.ts ab ../base ../head --n 10,100,1000 --rounds 3
Linux only (it reads /proc). 1000 children need about 1000 bash processes, a few GB of RAM and a ulimit -n of 8192 or more.`,
  ),
  Command.withSubcommands([runCommand, abCommand, compareCommand]),
);

if (import.meta.main) {
  Command.run(orchestrationScaleCommand, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeHttpClient.layerUndici,
        NodeSocket.layerWebSocketConstructor,
      ),
    ),
    Effect.catchTags({
      MetricsError: (error) =>
        Console.error(`orchestration-scale: ${error.message}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
    }),
    NodeRuntime.runMain,
  );
}
