import { expect, it } from "@effect/vitest";
import { EnvironmentId, type ServerSettings, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as JarvisCli from "./JarvisCli.ts";

const THREAD = ThreadId.make("thread-123");
const ENVIRONMENT = EnvironmentId.make("env-abc");
const INFO = {
  v: 1,
  type: "jarvis.info",
  contract: 1,
  copy: "main",
  paths: {
    db: "/Users/u/.local/state/jarvis/jarvis.db",
    dataDir: "/Users/u/.local/share/jarvis",
    runtimeDir: "/Users/u/.local/state/jarvis/run",
    socket: "/Users/u/.local/state/jarvis/run/desk.sock",
    feedDir: "/Users/u/.local/state/jarvis/run/desk-feed",
  },
  mcp: {
    name: "jarvis",
    command: "/Users/u/.bun/bin/bun",
    args: [
      "/Users/u/dev/jarvis/src/face/mcp.ts",
      "--db",
      "/Users/u/.local/state/jarvis/jarvis.db",
      "--socket",
      "/Users/u/.local/state/jarvis/run/desk.sock",
      "--data-dir",
      "/Users/u/.local/share/jarvis",
    ],
    threadArgs: ["--rucode-thread", "<threadId>", "--rucode-environment", "<environmentId>"],
  },
  morningPrompt: "Open today's thread: call the jarvis brief tool and post its text unchanged.",
  watcher: { reachable: true, protocol: 1 },
  store: { exists: true },
} as const;
const CARD = {
  id: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
  threadId: "thread-123",
  kind: "retry-pipeline",
  title: "Retry pipeline 4567 of group/app",
  source: "group/app!51",
  ask: "Retry failed pipeline 4567 on feature-x of group/app (!51): https://gitlab.example.com/group/app/-/pipelines/4567",
  context: null,
  options: [],
  effectText: "Retry the selected pipeline.",
  effectHash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  state: "proposed",
  reason: "I'd retry it; the failure is the flaky job again.",
  proposedAt: "2026-12-01T08:02:11.120Z",
  decidedAt: null,
  settledAt: null,
  expiresAt: "2026-12-01T20:02:11.120Z",
  outcome: null,
} as const;
const DECISION = { cardId: CARD.id, effectHash: CARD.effectHash, choice: "confirm" } as const;
const CARDS = { v: 1, type: "jarvis.cards", thread: "thread-123", cards: [CARD] };
const SUCCEEDED = {
  ...CARD,
  state: "succeeded",
  decidedAt: "2026-12-01T08:04:00.000Z",
  settledAt: "2026-12-01T08:04:01.000Z",
  outcome: { status: "succeeded", detail: null, receiptUrl: null },
} as const;
const DECIDED = { v: 1, type: "jarvis.decide", result: "succeeded", card: SUCCEEDED };
const ERROR_DETAIL = "The card already changed.\nRead it again.";
const HOST = { HOME: "/owner", PATH: "/opt/bin:/usr/bin", NOT_FOR_JARVIS: "server-only" };

const output = (stdout: string, code = 0, timedOut = false): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: timedOut ? null : ChildProcessSpawner.ExitCode(code),
  timedOut,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});
const json = (value: unknown, code = 0) =>
  Effect.succeed(output(`${JSON.stringify(value)}\n`, code));
const spawnFailure = (input: ProcessRunner.ProcessRunInput) =>
  Effect.fail(
    new ProcessRunner.ProcessSpawnError({
      command: input.command,
      argumentCount: input.args.length,
      cause: new Error("ENOENT"),
    }),
  );

interface SetupOptions {
  readonly enabled?: boolean;
  readonly host?: NodeJS.ProcessEnv;
  readonly environmentId?: string;
  readonly info?: ProcessRunner.ProcessRunner["Service"]["run"];
  readonly run?: ProcessRunner.ProcessRunner["Service"]["run"];
  readonly streamChanges?: Stream.Stream<ServerSettings>;
}

const setup = Effect.fnUntraced(function* (options: SetupOptions = {}) {
  const calls: ProcessRunner.ProcessRunInput[] = [];
  const info = options.info ?? (() => json(INFO));
  const run = options.run ?? (() => json(CARDS));
  const settingsLayer = ServerSettingsService.ServerSettingsService.layerTest({
    jarvis: {
      enabled: options.enabled ?? true,
      bunPath: "~/.bun/bin/bun",
      repoPath: "~/jarvis checkout",
    },
  });
  const settings = yield* ServerSettingsService.ServerSettingsService.pipe(
    Effect.provide(settingsLayer),
  );
  const layer = JarvisCli.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerSettingsService.ServerSettingsService, {
          ...settings,
          streamChanges: options.streamChanges ?? settings.streamChanges,
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(
            EnvironmentId.make(options.environmentId ?? ENVIRONMENT),
          ),
        }),
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.suspend(() => {
              calls.push(input);
              return input.args[1] === "info" ? info(input) : run(input);
            }),
        }),
      ),
    ),
  );
  const context = yield* Layer.build(layer).pipe(
    Effect.provideService(HostProcess.Environment, options.host ?? HOST),
    Effect.provideService(HostProcess.HomeDirectory, "/Users/u"),
  );
  const cli = Context.get(context, JarvisCli.JarvisCli);
  return { cli, settings, calls };
});

const blockedOperations = Effect.fnUntraced(function* (
  cli: JarvisCli.JarvisCli["Service"],
  code: string,
  detail: string,
) {
  expect(yield* cli.mcpServerFor(THREAD)).toEqual(Option.none());
  expect(yield* cli.cards(THREAD).pipe(Effect.flip)).toMatchObject({
    _tag: "JarvisCliFailure",
    code,
    detail,
    card: null,
  });
  expect(yield* cli.decide(DECISION).pipe(Effect.flip)).toMatchObject({
    _tag: "JarvisCliFailure",
    code,
    detail,
    card: null,
  });
});

it.effect("disabled Jarvis never invokes the runner through any entry point", () =>
  Effect.gen(function* () {
    const { cli, calls } = yield* setup({ enabled: false });
    const status = {
      availability: "disabled",
      detail: "Jarvis is turned off in this environment's settings.",
    };
    expect(yield* cli.info).toEqual(status);
    expect(yield* cli.status).toEqual(status);
    yield* blockedOperations(cli, status.availability, status.detail);
    expect(calls).toEqual([]);
  }),
);

it.effect("a cached ready result cannot authorize calls after Jarvis is disabled", () =>
  Effect.gen(function* () {
    const { cli, calls, settings } = yield* setup();
    expect((yield* cli.info).availability).toBe("ready");
    yield* settings.updateSettings({ jarvis: { enabled: false } });
    yield* blockedOperations(
      cli,
      "disabled",
      "Jarvis is turned off in this environment's settings.",
    );
    expect(calls.map((call) => call.args[1])).toEqual(["info"]);
  }),
);

it.effect("info expands both paths and passes only the documented environment", () =>
  Effect.gen(function* () {
    const { cli, calls } = yield* setup({ host: { ...HOST, JARVIS_COPY: "work" } });
    expect(yield* cli.info).toEqual({ availability: "ready", detail: null, info: INFO });
    expect(calls).toEqual([
      {
        command: "/Users/u/.bun/bin/bun",
        args: ["/Users/u/jarvis checkout/src/confirm/cli.ts", "info"],
        env: { HOME: "/owner", PATH: "/opt/bin:/usr/bin", JARVIS_COPY: "work" },
        inheritEnv: false,
        timeout: "15 seconds",
      },
    ]);
  }),
);

it.effect.each([0, -1, 2, Number.MAX_SAFE_INTEGER])(
  "contract %s disables every Jarvis operation",
  (contract) =>
    Effect.gen(function* () {
      const { cli, calls } = yield* setup({ info: () => json({ ...INFO, contract }) });
      const detail = "Jarvis needs updating before RuCode can use it.";
      expect(yield* cli.info).toEqual({ availability: "needs-update", detail });
      yield* blockedOperations(cli, "needs-update", detail);
      expect(calls.map((call) => call.args[1])).toEqual(["info"]);
    }),
);

it.effect.each([
  { v: 2, type: "jarvis.info", contract: 2, newBody: true },
  { ...INFO, v: 2 },
  { ...INFO, v: 0 },
  { ...INFO, v: -1 },
])("recognizes an incompatible envelope version before decoding its body", (response) =>
  Effect.gen(function* () {
    const { cli } = yield* setup({ info: () => json(response) });
    expect(yield* cli.status).toEqual({
      availability: "needs-update",
      detail: "Jarvis needs updating before RuCode can use it.",
    });
    expect(yield* cli.mcpServerFor(THREAD)).toEqual(Option.none());
  }),
);

it.effect.each([
  { ...INFO, type: "jarvis.cards", contract: 2 },
  { ...INFO, v: undefined, contract: 2 },
  { ...INFO, v: "2" },
  { ...INFO, contract: undefined },
  { ...INFO, contract: "2" },
  { ...INFO, store: {} },
  { ...INFO, watcher: { ...INFO.watcher, reachable: "false" } },
  { ...INFO, mcp: { ...INFO.mcp, args: "one string" } },
])("rejects a malformed version header or v1 info body", (response) =>
  Effect.gen(function* () {
    const { cli, calls } = yield* setup({ info: () => json(response) });
    const detail = "Jarvis isn't installed where this environment expects it.";
    expect(yield* cli.info).toEqual({ availability: "not-installed", detail });
    yield* blockedOperations(cli, "not-installed", detail);
    expect(calls.map((call) => call.args[1])).toEqual(["info"]);
  }),
);

it.effect.each([
  spawnFailure,
  () => json(INFO, 1),
  () => Effect.succeed(output("")),
  () => Effect.succeed(output("log line\n{}")),
])("treats discovery failure as not-installed", (info) =>
  Effect.gen(function* () {
    const { cli } = yield* setup({ info });
    expect(yield* cli.status).toEqual({
      availability: "not-installed",
      detail: "Jarvis isn't installed where this environment expects it.",
    });
  }),
);

it.effect("a missing store blocks every operation even if the watcher is down", () =>
  Effect.gen(function* () {
    const { cli, calls } = yield* setup({
      info: () =>
        json({ ...INFO, store: { exists: false }, watcher: { reachable: false, protocol: 1 } }),
    });
    const detail = "Jarvis hasn't run here yet, so it has no store.";
    expect(yield* cli.info).toEqual({ availability: "not-installed", detail });
    yield* blockedOperations(cli, "not-installed", detail);
    expect(calls.map((call) => call.args[1])).toEqual(["info"]);
  }),
);

const expectedMcp = (thread: string, environment: string) =>
  Option.some({
    type: "stdio",
    command: "/Users/u/.bun/bin/bun",
    args: [
      "/Users/u/dev/jarvis/src/face/mcp.ts",
      "--db",
      "/Users/u/.local/state/jarvis/jarvis.db",
      "--socket",
      "/Users/u/.local/state/jarvis/run/desk.sock",
      "--data-dir",
      "/Users/u/.local/share/jarvis",
      "--rucode-thread",
      thread,
      "--rucode-environment",
      environment,
    ],
    env: { HOME: "/owner", PATH: "/opt/bin:/usr/bin" },
  });

it.effect.each([true, false])("uses the info MCP entry with watcher reachability %s", (reachable) =>
  Effect.gen(function* () {
    const { cli, calls } = yield* setup({
      host: { ...HOST, JARVIS_COPY: "work" },
      info: () =>
        json({
          ...INFO,
          watcher: { reachable, protocol: reachable ? 1 : null, futureField: true },
          futureField: true,
        }),
    });
    expect(yield* cli.status).toEqual(
      reachable
        ? { availability: "ready", detail: null }
        : { availability: "watcher-down", detail: "Jarvis's watcher isn't running." },
    );
    expect(yield* cli.mcpServerFor(THREAD)).toEqual(expectedMcp("thread-123", "env-abc"));
    expect(calls.map((call) => call.args[1])).toEqual(["info"]);
  }),
);

it.effect.each(["a", "A9._:-", "x".repeat(128)])(
  "accepts an MCP thread and environment id of %s",
  (id) =>
    Effect.gen(function* () {
      const { cli } = yield* setup({ environmentId: id });
      expect(yield* cli.mcpServerFor(ThreadId.make(id))).toEqual(expectedMcp(id, id));
    }),
);

it.effect.each(["space here", "slash/here", "tail\n", "x".repeat(129)])(
  "rejects invalid MCP ids in either position",
  (id) =>
    Effect.gen(function* () {
      const badThread = yield* setup();
      const badEnvironment = yield* setup({ environmentId: id });
      expect(yield* badThread.cli.mcpServerFor(ThreadId.make(id))).toEqual(Option.none());
      expect(yield* badEnvironment.cli.mcpServerFor(THREAD)).toEqual(Option.none());
    }),
);

it.effect.each([
  [],
  [CARD],
  [
    CARD,
    { ...CARD, id: "0193a1b2-c3d4-7e5f-8a9b-1c2d3e4f5a6b", proposedAt: "2026-12-01T08:05:40.000Z" },
  ],
])("reads a cards envelope using Jarvis's default limit", (cards) =>
  Effect.gen(function* () {
    const { cli, calls } = yield* setup({
      info: () => json({ ...INFO, watcher: { reachable: false, protocol: null } }),
      run: () => json({ ...CARDS, cards, additive: "accepted" }),
    });
    expect(yield* cli.cards(THREAD)).toEqual(cards);
    expect(calls[1]).toEqual({
      command: "/Users/u/.bun/bin/bun",
      args: ["/Users/u/jarvis checkout/src/confirm/cli.ts", "cards", "--thread", "thread-123"],
      env: { HOME: "/owner", PATH: "/opt/bin:/usr/bin" },
      inheritEnv: false,
      timeout: "15 seconds",
    });
  }),
);

it.effect.each([
  { choice: "confirm", result: "succeeded", card: SUCCEEDED },
  {
    choice: "cancel",
    result: "cancelled",
    card: {
      ...CARD,
      state: "cancelled",
      decidedAt: "2026-12-01T08:04:00.000Z",
      outcome: { status: "cancelled", detail: "Cancelled in RuCode.", receiptUrl: null },
    },
  },
] as const)(
  "passes exact decision arguments for $choice and gives the process 125 seconds",
  ({ choice, result, card }) =>
    Effect.gen(function* () {
      const { cli, calls } = yield* setup({
        info: () => json({ ...INFO, watcher: { reachable: false, protocol: null } }),
        run: () => json({ v: 1, type: "jarvis.decide", result, card, extra: 1 }),
      });
      expect(yield* cli.decide({ ...DECISION, choice })).toEqual({ result, card });
      expect(calls[1]).toMatchObject({
        command: "/Users/u/.bun/bin/bun",
        args: [
          "/Users/u/jarvis checkout/src/confirm/cli.ts",
          "decide",
          "--card",
          "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
          "--hash",
          "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
          "--choice",
          choice,
          "--timeout-seconds",
          "110",
        ],
        env: { HOME: "/owner", PATH: "/opt/bin:/usr/bin" },
        inheritEnv: false,
      });
      expect(Duration.toMillis(Duration.fromInputUnsafe(calls[1]!.timeout!))).toBe(125_000);
      expect(JarvisCli.JARVIS_DECIDE_TIMEOUT_SECONDS).toBe(110);
      expect(calls[1]!.timeout).toBe("125 seconds");
      const flagAt = calls[1]!.args.indexOf("--timeout-seconds");
      expect(flagAt).toBeGreaterThan(-1);
      expect(calls[1]!.args[flagAt + 1]).toBe("110");
      expect(calls[0]!.args[1]).toBe("info");
      expect(calls[0]!.timeout).not.toBe("125 seconds");
    }),
);

it.effect("a repeated decision uses Jarvis's already-decided answer", () =>
  Effect.gen(function* () {
    let attempts = 0;
    const { cli, calls } = yield* setup({
      run: () =>
        ++attempts === 1
          ? json(DECIDED)
          : json(
              {
                v: 1,
                type: "jarvis.error",
                code: "already-decided",
                detail: ERROR_DETAIL,
                card: SUCCEEDED,
              },
              1,
            ),
    });
    expect(yield* cli.decide(DECISION)).toEqual({ result: "succeeded", card: SUCCEEDED });
    expect(yield* cli.decide(DECISION).pipe(Effect.flip)).toMatchObject({
      _tag: "JarvisCliFailure",
      code: "already-decided",
      detail: ERROR_DETAIL,
      card: SUCCEEDED,
    });
    expect(calls.map((call) => call.args[1])).toEqual(["info", "decide", "decide"]);
  }),
);

it.effect("preserves additive card fields from an error reply", () =>
  Effect.gen(function* () {
    const card = {
      ...CARD,
      futureField: true,
      options: [{ label: "OK", description: null, suggested: true, futureOptionField: 1 }],
    };
    const { cli } = yield* setup({
      run: () =>
        json({ v: 1, type: "jarvis.error", code: "hash-mismatch", detail: ERROR_DETAIL, card }, 1),
    });
    const failure = yield* cli.decide(DECISION).pipe(Effect.flip);
    expect(failure.card).toEqual(card);
  }),
);

it.effect.each([
  ["usage", 2, null],
  ["jarvis-down", 1, null],
  ["jarvis-mismatch", 1, null],
  ["unknown-card", 1, null],
  ["hash-mismatch", 1, CARD],
  ["already-decided", 1, SUCCEEDED],
  ["expired", 1, { ...CARD, state: "stale" }],
  ["choice-required", 1, CARD],
  ["execution-failed", 1, { ...CARD, state: "failed" }],
  ["outcome-unknown", 1, { ...CARD, state: "ambiguous" }],
  ["refused", 1, { ...CARD, state: "refused" }],
  ["timeout", 1, null],
  ["internal", 1, null],
] as const)("surfaces Jarvis's %s error with the original detail and card", ([code, exit, card]) =>
  Effect.gen(function* () {
    const { cli } = yield* setup({
      run: () =>
        json({ v: 1, type: "jarvis.error", code, detail: ERROR_DETAIL, card, extra: true }, exit),
    });
    const failures = yield* Effect.all([
      Effect.flip(cli.cards(THREAD)),
      Effect.flip(cli.decide(DECISION)),
    ]);
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(JarvisCli.JarvisCliFailure);
      expect({ code: failure.code, detail: failure.detail, card: failure.card }).toEqual({
        code,
        detail: ERROR_DETAIL,
        card,
      });
    }
  }),
);

it.effect.each([
  ["", 0],
  ["{", 0],
  ["null", 0],
  ["{}\n{}", 0],
  [JSON.stringify(INFO), 0],
  [JSON.stringify({ ...CARDS, v: 2 }), 0],
  [JSON.stringify({ ...CARDS, cards: undefined }), 0],
  [JSON.stringify({ ...CARDS, cards: [{ ...CARD, effectHash: "a".repeat(63) }] }), 0],
  [JSON.stringify({ ...CARDS, cards: [{ ...CARD, effectHash: "a".repeat(65) }] }), 0],
  [JSON.stringify({ ...CARDS, cards: [{ ...CARD, effectHash: "A".repeat(64) }] }), 0],
  [JSON.stringify({ ...CARDS, thread: "other" }), 0],
  [JSON.stringify({ ...CARDS, cards: [{ ...CARD, threadId: "other" }] }), 0],
  [JSON.stringify(CARDS), 1],
  [
    JSON.stringify({ v: 2, type: "jarvis.error", code: "usage", detail: ERROR_DETAIL, card: null }),
    2,
  ],
  [
    JSON.stringify({ v: 1, type: "jarvis.error", code: "other", detail: ERROR_DETAIL, card: null }),
    1,
  ],
  [JSON.stringify({ v: 1, type: "jarvis.error", code: "usage", detail: ERROR_DETAIL }), 2],
  [
    JSON.stringify({ v: 1, type: "jarvis.error", code: "usage", detail: ERROR_DETAIL, card: null }),
    0,
  ],
  [
    JSON.stringify({ v: 1, type: "jarvis.error", code: "usage", detail: ERROR_DETAIL, card: null }),
    3,
  ],
] as const)("rejects invalid cards replies at exit %s/%s", ([stdout, code]) =>
  Effect.gen(function* () {
    const { cli } = yield* setup({ run: () => Effect.succeed(output(stdout, code)) });
    expect(yield* cli.cards(THREAD).pipe(Effect.flip)).toMatchObject({
      code: "bad-output",
      card: null,
    });
  }),
);

it.effect.each([
  [CARDS, 0],
  [DECIDED, 1],
  [{ ...DECIDED, v: 2 }, 0],
  [{ ...DECIDED, result: "cancelled" }, 0],
  [{ ...DECIDED, card: { ...SUCCEEDED, id: "different" } }, 0],
  [{ ...DECIDED, card: { ...SUCCEEDED, effectHash: "f".repeat(64) } }, 0],
] as const)(
  "rejects a decide reply that does not match the request and exit status",
  ([response, code]) =>
    Effect.gen(function* () {
      const { cli } = yield* setup({ run: () => json(response, code) });
      expect(yield* cli.decide(DECISION).pipe(Effect.flip)).toMatchObject({
        code: "bad-output",
        card: null,
      });
    }),
);

it.effect.each([{ stdoutInvalidUtf8: true }, { stdoutTruncated: true }])(
  "rejects unreliable stdout even when its retained text decodes",
  (flags) =>
    Effect.gen(function* () {
      const { cli } = yield* setup({
        run: () => Effect.succeed({ ...output(JSON.stringify(DECIDED)), ...flags }),
      });
      expect(yield* cli.decide(DECISION).pipe(Effect.flip)).toMatchObject({
        code: "bad-output",
        card: null,
      });
    }),
);

it.effect.each([
  [
    "timeout",
    (input: ProcessRunner.ProcessRunInput) =>
      Effect.fail(
        new ProcessRunner.ProcessTimeoutError({
          command: input.command,
          argumentCount: input.args.length,
          timeoutMs: 125_000,
        }),
      ),
  ],
  ["timeout", () => Effect.succeed(output(JSON.stringify(DECIDED), 0, true))],
  ["spawn-failed", spawnFailure],
] as const)("maps a runner failure to %s", ([code, run]) =>
  Effect.gen(function* () {
    const { cli } = yield* setup({ run });
    const failures = yield* Effect.all([
      Effect.flip(cli.cards(THREAD)),
      Effect.flip(cli.decide(DECISION)),
    ]);
    for (const failure of failures) {
      expect(failure).toMatchObject({ code, card: null });
    }
  }),
);

it.effect("shares concurrent discovery and refreshes at the 30-second boundary", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const complete = yield* Deferred.make<void>();
    const { cli, calls } = yield* setup({
      info: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(complete)),
          Effect.andThen(json(INFO)),
        ),
    });
    const both = yield* Effect.all([cli.info, cli.status], { concurrency: 2 }).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Deferred.await(started);
    yield* Deferred.succeed(complete, undefined);
    expect(yield* Fiber.join(both)).toEqual([
      { availability: "ready", detail: null, info: INFO },
      { availability: "ready", detail: null },
    ]);
    yield* TestClock.adjust("29999 millis");
    expect((yield* cli.status).availability).toBe("ready");
    expect(calls.map((call) => call.args[1])).toEqual(["info"]);
    yield* TestClock.adjust("1 millis");
    expect((yield* cli.status).availability).toBe("ready");
    expect(calls.map((call) => call.args[1])).toEqual(["info", "info"]);
  }),
);

it.effect("uses changed settings immediately, before a prior discovery result expires", () =>
  Effect.gen(function* () {
    const { cli, calls, settings } = yield* setup();
    yield* cli.info;
    yield* settings.updateSettings({
      jarvis: { repoPath: "/second checkout", bunPath: "/usr/bin/bun" },
    });
    expect((yield* cli.info).availability).toBe("ready");
    expect(calls.map((call) => [call.command, call.args[0]])).toEqual([
      ["/Users/u/.bun/bin/bun", "/Users/u/jarvis checkout/src/confirm/cli.ts"],
      ["/usr/bin/bun", "/second checkout/src/confirm/cli.ts"],
    ]);
  }),
);

it.effect.each([false, true])(
  "invalidates cached discovery only for a Jarvis settings change (%s)",
  (changesJarvis) =>
    Effect.gen(function* () {
      const writes = yield* Queue.unbounded<ServerSettings>();
      const processed = yield* Deferred.make<void>();
      const streamChanges = Stream.fromEffect(Queue.take(writes)).pipe(
        Stream.concat(Stream.fromEffect(Deferred.succeed(processed, undefined)).pipe(Stream.drain)),
      );
      const { cli, calls, settings } = yield* setup({ streamChanges });
      const initial = yield* settings.getSettings;
      yield* cli.info;
      const changed = yield* settings.updateSettings(
        changesJarvis ? { jarvis: { enabled: false } } : {},
      );
      yield* Queue.offer(writes, changed);
      yield* Deferred.await(processed);
      yield* settings.updateSettings({ jarvis: initial.jarvis });
      expect((yield* cli.info).availability).toBe("ready");
      expect(calls.map((call) => call.args[1])).toEqual(
        changesJarvis ? ["info", "info"] : ["info"],
      );
    }),
);
