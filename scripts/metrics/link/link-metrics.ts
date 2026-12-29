#!/usr/bin/env node
// Measures what one connected client costs, and how fresh it stays, on a slow and lossy link: the
// real server and the real RPC session, with Linux netem between them and every IP packet counted.
// See docs/internals/16_performance-regressions.md.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  BearerConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import * as RpcSession from "@t3tools/client-runtime/rpc-session";
import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadStreamItem,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Socket from "effect/socket/Socket";

import { prepareHome, SCENARIO_MACHINE_ENV } from "../../scenarios/start-app.ts";
import { run } from "../../scenarios/shell.ts";
import { round } from "../core/report.ts";
import { descendantsOf, freePort, MetricsError, nowMs, output } from "../core/run.ts";

/** One-way delay, so a round trip costs twice this. Rates are per direction. */
interface LinkProfile {
  readonly delayMs: number;
  readonly kbit: number;
  readonly lossPercent: number;
}
const PROFILES = {
  "slow-3g": { delayMs: 200, kbit: 400, lossPercent: 1 },
  edge: { delayMs: 300, kbit: 60, lossPercent: 2 },
  lte: { delayMs: 25, kbit: 20_000, lossPercent: 0 },
  lan: { delayMs: 0.5, kbit: 1_000_000, lossPercent: 0 },
} satisfies Record<string, LinkProfile>;
type ProfileName = keyof typeof PROFILES;

const IN_NAMESPACE = "T3_LINK_METRICS_NAMESPACE";
const REPLAY_AGENT = new URL("../../../apps/server/scripts/dev-replay-agent.ts", import.meta.url);
// The loopback device counts an Ethernet header that no real access link charges this way.
const LOOPBACK_HEADER_BYTES = 14;
const ACTIVITY_REPORT_EVERY = Duration.seconds(25);

const JsonObject = Schema.Record(Schema.String, Schema.Unknown);
const decodeJson = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
const decodeJsonObject = Schema.decodeUnknownEffect(JsonObject);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const QdiscStats = Schema.Array(
  Schema.Struct({
    kind: Schema.String,
    handle: Schema.String,
    bytes: Schema.Number,
    packets: Schema.Number,
    drops: Schema.Number,
  }),
);

interface Traffic {
  readonly packets: number;
  readonly bytes: number;
}
interface LinkTraffic {
  readonly down: Traffic;
  readonly up: Traffic;
}

const tc = (args: string) =>
  run("tc", args.split(" ")).pipe(
    Effect.mapError((cause) => new MetricsError({ message: `tc ${args}`, cause })),
  );

/** Shapes only the server's port, each direction on its own queue, at a real link's packet size. */
const shapeLink = Effect.fn("linkMetrics.shapeLink")(function* (port: number, link: LinkProfile) {
  const netem = (lossPercent: number) =>
    `netem delay ${link.delayMs}ms rate ${link.kbit}kbit loss ${lossPercent}% limit 1000`;
  yield* tc(
    "qdisc replace dev lo root handle 1: prio bands 3 priomap 2 2 2 2 2 2 2 2 2 2 2 2 2 2 2 2",
  );
  yield* tc(`qdisc replace dev lo parent 1:1 handle 10: ${netem(link.lossPercent)}`);
  yield* tc(`qdisc replace dev lo parent 1:2 handle 20: ${netem(link.lossPercent)}`);
  yield* tc(
    `filter replace dev lo parent 1: protocol ip prio 1 u32 match ip sport ${port} 0xffff flowid 1:1`,
  );
  yield* tc(
    `filter replace dev lo parent 1: protocol ip prio 2 u32 match ip dport ${port} 0xffff flowid 1:2`,
  );
  const setLoss = (lossPercent: number) =>
    Effect.all(
      [
        tc(`qdisc change dev lo parent 1:1 handle 10: ${netem(lossPercent)}`),
        tc(`qdisc change dev lo parent 1:2 handle 20: ${netem(lossPercent)}`),
      ],
      { discard: true },
    );
  return {
    blackout: (duration: Duration.Input) =>
      setLoss(100).pipe(
        Effect.andThen(Effect.sleep(duration)),
        Effect.andThen(setLoss(link.lossPercent)),
      ),
  };
});

/** Packets the sender put on the link, the ones the link then lost included. */
const readTraffic = Effect.gen(function* () {
  const { stdout } = yield* run("tc", ["-s", "-j", "qdisc", "show", "dev", "lo"]);
  const stats = yield* decodeJson(QdiscStats)(stdout);
  const queue = (handle: string): Traffic => {
    const found = stats.find((entry) => entry.handle === handle);
    const packets = found?.packets ?? 0;
    return {
      packets: packets + (found?.drops ?? 0),
      bytes: (found?.bytes ?? 0) - packets * LOOPBACK_HEADER_BYTES,
    };
  };
  return { down: queue("10:"), up: queue("20:") } satisfies LinkTraffic;
}).pipe(Effect.mapError((cause) => new MetricsError({ message: "reading tc counters", cause })));

const trafficBetween = (before: LinkTraffic, after: LinkTraffic): LinkTraffic => ({
  down: {
    packets: after.down.packets - before.down.packets,
    bytes: after.down.bytes - before.down.bytes,
  },
  up: { packets: after.up.packets - before.up.packets, bytes: after.up.bytes - before.up.bytes },
});

const percentile = (values: ReadonlyArray<number>, share: number) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted.length === 0
    ? null
    : round(sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]!, 0);
};

/** A server with one finished thread and one whose replayed turn streams for many minutes. */
const startServer = Effect.fn("linkMetrics.startServer")(function* (checkout: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const http = yield* HttpClient.HttpClient;
  const node = yield* HostProcess.ExecutablePath;
  const hostEnvironment = yield* HostProcess.Environment;
  const serverDir = path.join(checkout, "apps/server");
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "link-metrics-" });
  const baseDir = path.join(home, "base");
  yield* prepareHome(baseDir);
  const settingsFile = path.join(baseDir, "userdata/settings.json");
  const settings = yield* fs
    .readFileString(settingsFile)
    .pipe(Effect.flatMap(decodeJson(JsonObject)));
  yield* fs.writeFileString(
    settingsFile,
    encodeJson({
      ...settings,
      providerInstances: {
        ...(yield* decodeJsonObject(settings.providerInstances)),
        devReplay: {
          displayName: "Replay (dev)",
          driver: "acpRegistry",
          config: {
            source: "local",
            commandPath: node,
            commandArgs: [yield* path.fromFileUrl(REPLAY_AGENT)],
          },
        },
      },
    }),
  );
  const project = path.join(home, "project");
  yield* fs.makeDirectory(project);
  yield* fs.writeFileString(path.join(project, "README.md"), "# bench\n");
  yield* run("git", ["-c", "init.defaultRefFormat=files", "init", "-q", "-b", "main"], {
    cwd: project,
  });
  yield* run("git", ["add", "."], { cwd: project });
  yield* run(
    "git",
    ["-c", "user.email=bench@t3.codes", "-c", "user.name=bench", "commit", "-qm", "init"],
    { cwd: project },
  );
  const dropped = new Set(["T3CODE_HOME", "XDG_CONFIG_HOME", "VITE_HTTP_URL", "VITE_WS_URL"]);
  const env = {
    ...Object.fromEntries(
      Object.entries(hostEnvironment).filter(
        (entry): entry is [string, string] => entry[1] !== undefined && !dropped.has(entry[0]),
      ),
    ),
    HOME: home,
    OTEL_SDK_DISABLED: "true",
    T3CODE_DEV_SEED: "0",
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
    ...SCENARIO_MACHINE_ENV,
  };
  const port = yield* freePort;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      node,
      ["src/bin.ts", "serve", "--base-dir", baseDir, "--port", `${port}`, "--host", "127.0.0.1"],
      {
        cwd: serverDir,
        env,
        extendEnv: false,
        forceKillAfter: Duration.seconds(10),
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      },
    ),
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const spawned = yield* descendantsOf(Number(child.pid)).pipe(Effect.orElseSucceed(() => []));
      yield* child
        .kill({ killSignal: "SIGTERM", forceKillAfter: Duration.seconds(10) })
        .pipe(Effect.timeout(Duration.seconds(15)), Effect.ignore);
      if (spawned.length > 0) yield* output("kill", ["-9", ...spawned.map(String)]);
    }).pipe(Effect.ignore),
  );
  const origin = `http://127.0.0.1:${port}`;
  const environmentId = yield* http.get(`${origin}/.well-known/t3/environment`).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(
      HttpClientResponse.schemaBodyJson(Schema.Struct({ environmentId: EnvironmentId })),
    ),
    Effect.map((descriptor) => descriptor.environmentId),
    Effect.timeout(Duration.seconds(1)),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(200)), times: 300 }),
    Effect.mapError((cause) => new MetricsError({ message: "the server never answered", cause })),
  );
  yield* fs.exists(path.join(baseDir, "userdata/server-runtime.json")).pipe(
    Effect.filterOrFail((recorded) => recorded),
    Effect.retry({ schedule: Schedule.spaced(Duration.millis(100)), times: 3_000 }),
    Effect.mapError(() => new MetricsError({ message: "server never recorded its runtime state" })),
  );
  const cli = (...args: ReadonlyArray<string>) =>
    run(node, ["src/bin.ts", ...args, "--base-dir", baseDir], { cwd: serverDir, env }).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
    );
  yield* cli("project", "add", project);
  const thread = (model: string, ...flags: ReadonlyArray<string>) =>
    cli(
      "thread",
      "start",
      project,
      "Start",
      "--title",
      model,
      "--provider",
      "devReplay",
      "--model",
      model,
      "--json",
      ...flags,
    ).pipe(
      Effect.flatMap(decodeJson(Schema.Struct({ threadId: ThreadId }))),
      Effect.map(({ threadId }) => threadId),
    );
  return {
    port,
    origin,
    environmentId,
    project,
    token: yield* cli("auth", "session", "issue", "--token-only"),
    idleThread: yield* thread("multi-turn", "--wait"),
    startStreaming: thread,
  };
});
type Server = Effect.Success<ReturnType<typeof startServer>>;

// `ws` compresses both directions as browsers do; Node's own WebSocket only inflates.
const layerWebSocket = Layer.succeed(
  Socket.WebSocketConstructor,
  (url, protocols) =>
    new NodeWS.WebSocket(url, protocols as string | string[] | undefined, {
      perMessageDeflate: true,
    }) as unknown as globalThis.WebSocket,
);

const connect = Effect.fn("linkMetrics.connect")(function* (server: Server) {
  const http = yield* HttpClient.HttpClient;
  const { ticket } = yield* http
    .execute(
      HttpClientRequest.post(`${server.origin}/api/auth/websocket-ticket`).pipe(
        HttpClientRequest.bearerToken(server.token),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    );
  const factory = yield* RpcSession.RpcSessionFactory;
  const prepared: PreparedConnection = {
    environmentId: server.environmentId,
    label: "bench",
    httpBaseUrl: server.origin,
    socketUrl: `${server.origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
    httpAuthorization: null,
    target: new BearerConnectionTarget({
      environmentId: server.environmentId,
      label: "bench",
      connectionId: "bench",
    }),
  };
  const session = yield* factory.connect(prepared);
  yield* session.ready;
  return session;
});

interface ThreadWatch {
  /** Milliseconds from the server recording an event to this client decoding it. */
  staleness: Array<number>;
  sequence: number | undefined;
  items: number;
}

/** Holds what an open web app holds: config, the sidebar, branch status, a thread and presence. */
const attach = Effect.fn("linkMetrics.attach")(function* (
  server: Server,
  threadId: ThreadId,
  watch: ThreadWatch,
) {
  const session = yield* connect(server);
  const { client } = session;
  const synchronized = yield* Deferred.make<void>();
  const shellSynchronized = yield* Deferred.make<void>();
  yield* client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({
    requestCompletionMarker: true,
    omitIdleSubagents: true,
    omitOlderSettled: true,
  }).pipe(
    Stream.runForEach((item) =>
      item.kind === "synchronized" ? Deferred.succeed(shellSynchronized, undefined) : Effect.void,
    ),
    Effect.forkScoped,
  );
  yield* client[WS_METHODS.subscribeVcsStatus]({ cwd: server.project }).pipe(
    Stream.runDrain,
    Effect.forkScoped,
  );
  const onItem = Effect.fnUntraced(function* (item: OrchestrationV2ThreadStreamItem) {
    if (item.kind === "synchronized") yield* Deferred.succeed(synchronized, undefined);
    if (item.kind === "snapshot") watch.sequence = item.snapshotSequence;
    if (item.kind !== "event") return;
    watch.items += 1;
    watch.sequence = item.sequence;
    watch.staleness.push(
      (yield* Clock.currentTimeMillis) - DateTime.toEpochMillis(item.event.occurredAt),
    );
  });
  yield* client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
    threadId,
    requestCompletionMarker: true,
    acceptBoundedSnapshot: true,
    acceptDeferredWork: true,
    acceptCompactTurnItems: true,
    acceptCompactIds: true,
    acceptDedupedBodies: true,
    acceptTextAppends: true,
    ...(watch.sequence === undefined ? {} : { afterSequence: watch.sequence }),
  }).pipe(Stream.runForEach(onItem), Effect.forkScoped);
  yield* client[WS_METHODS.serverReportClientActivity]({
    clientId: "bench",
    clientKind: "web",
    visible: true,
    focused: true,
    recentlyInteracted: true,
    appState: "active",
    scopes: [{ type: "provider-status" }, { type: "vcs-status", cwd: server.project }],
    ttlMs: 45_000,
    observedAt: yield* DateTime.now,
  }).pipe(Effect.ignore, Effect.repeat(Schedule.spaced(ACTIVITY_REPORT_EVERY)), Effect.forkScoped);
  yield* Deferred.await(synchronized);
  yield* Deferred.await(shellSynchronized);
  return session;
});

const newWatch = (sequence?: number): ThreadWatch => ({ staleness: [], sequence, items: 0 });

/** Traffic over `seconds`, normalised per minute so windows of different lengths compare. */
const measureWindow = Effect.fn("linkMetrics.window")(function* (seconds: number) {
  const before = yield* readTraffic;
  yield* Effect.sleep(Duration.seconds(seconds));
  const spent = trafficBetween(before, yield* readTraffic);
  const perMinute = (value: number) => round((value * 60) / seconds, 0);
  return {
    downPacketsPerMin: perMinute(spent.down.packets),
    upPacketsPerMin: perMinute(spent.up.packets),
    downBytesPerMin: perMinute(spent.down.bytes),
    upBytesPerMin: perMinute(spent.up.bytes),
  };
});

const timed = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const before = yield* readTraffic;
  const startedAt = yield* nowMs;
  const value = yield* effect;
  const ms = round((yield* nowMs) - startedAt, 0);
  const spent = trafficBetween(before, yield* readTraffic);
  return {
    value,
    cost: {
      ms,
      downPackets: spent.down.packets,
      upPackets: spent.up.packets,
      downBytes: spent.down.bytes,
      upBytes: spent.up.bytes,
    },
  };
});

const measure = Effect.fn("linkMetrics.measure")(function* (
  checkout: string,
  profile: ProfileName,
  seconds: number,
  answer: AnswerName,
) {
  yield* run("ip", ["link", "set", "lo", "mtu", "1500", "up"]);
  // Offloads would merge segments and count one packet where a real link carries many.
  yield* run("ethtool", ["-K", "lo", "tso", "off", "gso", "off", "gro", "off"]);
  yield* Console.error(`starting the server of ${checkout}...`);
  const server = yield* startServer(checkout);
  const streaming = yield* server.startStreaming(ANSWERS[answer].model);
  const link = yield* shapeLink(server.port, PROFILES[profile]);

  yield* Console.error(`${profile}: idle client`);
  const idle = yield* Effect.scoped(
    Effect.gen(function* () {
      const opened = yield* timed(attach(server, server.idleThread, newWatch()));
      yield* Effect.sleep("3 seconds");
      return { open: opened.cost, window: yield* measureWindow(seconds) };
    }),
  );

  yield* Console.error(`${profile}: client watching a working thread`);
  const watch = newWatch();
  const working = yield* Effect.scoped(
    Effect.gen(function* () {
      const session = yield* attach(server, streaming, watch);
      yield* Effect.sleep(ANSWERS[answer].warmup);
      watch.staleness = [];
      watch.items = 0;
      const answers: Array<number> = [];
      yield* Effect.gen(function* () {
        const startedAt = yield* nowMs;
        yield* session.probe;
        answers.push((yield* nowMs) - startedAt);
      }).pipe(Effect.repeat(Schedule.spaced("3 seconds")), Effect.ignore, Effect.forkScoped);
      const window = yield* measureWindow(seconds);
      return {
        ...window,
        updates: watch.items,
        stalenessMsP50: percentile(watch.staleness, 0.5),
        stalenessMsP95: percentile(watch.staleness, 0.95),
        answerMsP50: percentile(answers, 0.5),
        answerMsP95: percentile(answers, 0.95),
      };
    }),
  );

  yield* Console.error(`${profile}: 8 s blackout under a working thread`);
  const blackout = yield* Effect.scoped(
    Effect.gen(function* () {
      const session = yield* attach(server, streaming, watch);
      yield* Effect.sleep("2 seconds");
      yield* link.blackout("8 seconds");
      watch.staleness = [];
      const recovered = yield* timed(
        Effect.suspend(() =>
          (watch.staleness.at(-1) ?? Infinity) < 2_000 ? Effect.void : Effect.fail("stale"),
        ).pipe(
          Effect.retry(Schedule.spaced("20 millis")),
          Effect.raceFirst(session.closed.pipe(Effect.ignore)),
          Effect.timeoutOption("60 seconds"),
        ),
      );
      return { ...recovered.cost, freshAgain: (watch.staleness.at(-1) ?? Infinity) < 2_000 };
    }),
  );

  yield* Console.error(`${profile}: reconnect with a cursor`);
  yield* Effect.sleep("5 seconds");
  const resume = yield* Effect.scoped(timed(attach(server, streaming, watch)));
  return {
    profile,
    seconds,
    open: idle.open,
    idle: idle.window,
    working,
    blackout,
    resume: resume.cost,
  };
});

const ANSWERS = {
  short: { model: "bench-stream", warmup: "3 seconds" },
  // Past 32 K characters compression no longer reaches the previous copy of the answer.
  long: { model: "bench-answer", warmup: "20 seconds" },
} as const;
type AnswerName = keyof typeof ANSWERS;

const command = Command.make(
  "link-metrics",
  {
    profile: Flag.Literals(
      "profile",
      Object.keys(PROFILES) as [ProfileName, ...ProfileName[]],
    ).pipe(Flag.withDefault("slow-3g" as ProfileName)),
    answer: Flag.Literals("answer", Object.keys(ANSWERS) as [AnswerName, ...AnswerName[]]).pipe(
      Flag.withDescription("Whether the working thread writes short messages or one long answer."),
      Flag.withDefault("short" as AnswerName),
    ),
    seconds: Flag.Int("seconds").pipe(
      Flag.withDescription("Length of the idle and working windows."),
      Flag.withDefault(60),
    ),
  },
  Effect.fn("linkMetrics.run")(function* ({ profile, seconds, answer }) {
    const path = yield* Path.Path;
    const checkout = path.resolve(import.meta.dirname, "../../..");
    if ((yield* HostProcess.Platform) !== "linux") {
      return yield* new MetricsError({ message: "netem is Linux only" });
    }
    if (!(yield* Config.Boolean(IN_NAMESPACE).pipe(Config.withDefault(false)))) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(
          "unshare",
          [
            "-rn",
            yield* HostProcess.ExecutablePath,
            path.join(import.meta.dirname, "link-metrics.ts"),
            "--profile",
            profile,
            "--seconds",
            `${seconds}`,
            "--answer",
            answer,
          ],
          {
            env: { [IN_NAMESPACE]: "true" },
            extendEnv: true,
            stdin: "ignore",
            stdout: "inherit",
            stderr: "inherit",
          },
        ),
      );
      if ((yield* child.exitCode) !== 0) {
        return yield* new MetricsError({ message: "the run inside the namespace failed" });
      }
      return;
    }
    yield* Console.log(encodeJson(yield* measure(checkout, profile, seconds, answer)));
  }, Effect.scoped),
).pipe(
  Command.withDescription(
    "Run the real server and one client over a shaped loopback in a private network namespace (no root needed) and print the packets and bytes each direction spends, and how stale the client gets.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "1" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        FetchHttpClient.layer,
        // One for every connection, as in the clients: it keeps what a reconnect need not send again.
        RpcSession.layer({
          environmentThemes: true,
          usageLimitSources: true,
          usageLimitsCommand: true,
        }).pipe(Layer.provide(layerWebSocket)),
      ),
    ),
    NodeRuntime.runMain,
  );
}
