import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as UsageLimitHistory from "./UsageLimitHistory.ts";

const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const claudeA = ProviderInstanceId.make("claude-a");
const claudeB = ProviderInstanceId.make("claude-b");
const claudeOff = ProviderInstanceId.make("claude-off");
const codexX = ProviderInstanceId.make("codex-x");

const window = (id: string, usedPercent: number, resetsAt?: string): ServerProviderUsageWindow => ({
  id,
  kind: id === "five_hour" ? "session" : "weekly",
  label: id,
  usedPercent,
  ...(resetsAt === undefined ? {} : { resetsAt }),
});

const provider = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver?: string;
  readonly enabled?: boolean;
  readonly email?: string;
  readonly windows?: ReadonlyArray<ServerProviderUsageWindow>;
  readonly unavailable?: true;
}): ServerProvider => ({
  instanceId: input.instanceId,
  driver: ProviderDriverKind.make(input.driver ?? "claudeAgent"),
  enabled: input.enabled ?? true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated", ...(input.email === undefined ? {} : { email: input.email }) },
  checkedAt: iso(NOW),
  models: [],
  slashCommands: [],
  skills: [],
  ...(input.windows === undefined
    ? {}
    : {
        usageLimits: {
          checkedAt: iso(NOW),
          windows: input.windows,
          ...(input.unavailable ? { unavailable: { reason: "probeFailed" as const } } : {}),
        },
      }),
});

const FIVE_HOUR_RESET = "2026-12-11T15:00:00.000Z";
const WEEK_RESET = "2026-12-15T00:00:00.000Z";
const bothWindows = (five: number, week: number, fiveReset = FIVE_HOUR_RESET) => [
  window("five_hour", five, fiveReset),
  window("seven_day", week, WEEK_RESET),
];

const sampleLine = (
  atMs: number,
  instanceId: ProviderInstanceId = claudeA,
  windows: ReadonlyArray<{ id: string; usedPercent: number; resetsAt?: string }> = [
    { id: "five_hour", usedPercent: 10, resetsAt: FIVE_HOUR_RESET },
  ],
) => JSON.stringify({ v: 1, at: iso(atMs), instanceId, account: "me@example.com", windows });

const layer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-usage-limit-history-",
}).pipe(Layer.provideMerge(NodeServices.layer));

const files = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filePath = path.join(stateDir, UsageLimitHistory.USAGE_LIMIT_SAMPLES_FILE);
  return {
    stateDir,
    write: (text: string) => fileSystem.writeFileString(filePath, text),
    exists: fileSystem.exists(filePath),
    read: fileSystem.readFileString(filePath),
    readLines: fileSystem
      .readFileString(filePath)
      .pipe(Effect.map((text) => text.split("\n").filter((line) => line !== ""))),
  };
});

const start = Effect.fn("start")(function* (initial: ReadonlyArray<ServerProvider> = []) {
  const providers = yield* Ref.make(initial);
  const changes = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
  const consumed = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
  const attempts: ProviderInstanceId[] = [];
  const refreshed: ProviderInstanceId[] = [];
  const failing = new Set<ProviderInstanceId>();
  const registry = Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.gen(function* () {
      const base = yield* ProviderRegistry.ProviderRegistry;
      return {
        ...base,
        getProviders: Ref.get(providers),
        refreshUsageLimits: (instanceId) =>
          Effect.suspend(() => {
            if (instanceId === undefined) return Effect.void;
            attempts.push(instanceId);
            if (failing.has(instanceId)) return Effect.die("probe failed");
            refreshed.push(instanceId);
            return Effect.void;
          }),
        streamChanges: Stream.fromQueue(changes).pipe(
          Stream.tap((batch) => Queue.offer(consumed, batch)),
        ),
      } satisfies ProviderRegistry.ProviderRegistry["Service"];
    }),
  ).pipe(Layer.provide(ProviderRegistryMock.layer()));
  const context = yield* Layer.build(UsageLimitHistory.layer.pipe(Layer.provide(registry)));
  // Lets the forked loops reach their first sleep before the test moves the clock.
  yield* Effect.yieldNow;
  const history = Context.get(context, UsageLimitHistory.UsageLimitHistory);
  return {
    history,
    attempts,
    refreshed,
    failing,
    /** Publishes one registry change and returns once the recorder has handled it. */
    publish: Effect.fn("publish")(function* (batch: ReadonlyArray<ServerProvider>) {
      yield* Queue.offer(changes, batch);
      yield* Queue.take(consumed);
      // The recorder pulls the next change only after it finished the previous one.
      yield* Queue.offer(changes, []);
      yield* Queue.take(consumed);
    }),
  };
});

const parsed = (lines: ReadonlyArray<string>) =>
  lines.map((line) => JSON.parse(line) as Record<string, unknown>);

it.effect("records a Claude snapshot with a 5-hour or weekly window as one line", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const file = yield* files;
    const { publish } = yield* start();
    yield* publish([
      provider({
        instanceId: claudeA,
        email: "me@example.com",
        windows: bothWindows(12.5, 40),
      }),
      provider({ instanceId: claudeB, windows: [window("seven_day", 7, WEEK_RESET)] }),
    ]);
    expect(parsed(yield* file.readLines)).toEqual([
      {
        v: 1,
        at: "2026-12-11T12:00:00.000Z",
        instanceId: "claude-a",
        account: "me@example.com",
        windows: [
          { id: "five_hour", usedPercent: 12.5, resetsAt: FIVE_HOUR_RESET },
          { id: "seven_day", usedPercent: 40, resetsAt: WEEK_RESET },
        ],
      },
      {
        v: 1,
        at: "2026-12-11T12:00:00.000Z",
        instanceId: "claude-b",
        account: "claude-b",
        windows: [{ id: "seven_day", usedPercent: 7, resetsAt: WEEK_RESET }],
      },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps only the 5-hour and weekly windows, and nothing when there are none", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const file = yield* files;
    const { publish } = yield* start();
    yield* publish([
      provider({
        instanceId: claudeA,
        windows: [
          window("seven_day_sonnet", 5),
          window("five_hour", 1, FIVE_HOUR_RESET),
          window("monthly", 9),
          window("seven_day", 2, WEEK_RESET),
        ],
      }),
      provider({ instanceId: claudeB, windows: [window("seven_day_sonnet", 5)] }),
    ]);
    const lines = parsed(yield* file.readLines);
    expect(lines.map((line) => line.instanceId)).toEqual(["claude-a"]);
    expect(lines[0]?.windows).toEqual([
      { id: "five_hour", usedPercent: 1, resetsAt: FIVE_HOUR_RESET },
      { id: "seven_day", usedPercent: 2, resetsAt: WEEK_RESET },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("writes nothing for a non-Claude provider or an unreadable Claude reading", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const file = yield* files;
    const { publish } = yield* start();
    yield* publish([
      provider({ instanceId: codexX, driver: "codex", windows: bothWindows(50, 60) }),
      provider({ instanceId: claudeA, windows: bothWindows(50, 60), unavailable: true }),
      provider({ instanceId: claudeB }),
    ]);
    expect(yield* file.exists).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips an identical reading younger than five minutes and writes it at five", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const file = yield* files;
    const { publish } = yield* start();
    const reading = (five: number, fiveReset = FIVE_HOUR_RESET) => [
      provider({ instanceId: claudeA, windows: bothWindows(five, 40, fiveReset) }),
    ];
    yield* publish(reading(10));
    yield* publish(reading(10));
    expect(yield* file.readLines).toHaveLength(1);

    yield* TestClock.adjust(5 * MINUTE - 1_000);
    yield* publish(reading(10));
    expect(yield* file.readLines).toHaveLength(1);

    yield* publish(reading(11));
    expect(yield* file.readLines).toHaveLength(2);

    yield* TestClock.adjust(5 * MINUTE - 1_000);
    yield* publish(reading(11));
    expect(yield* file.readLines).toHaveLength(2);

    yield* TestClock.adjust(1_000);
    yield* publish(reading(11));
    expect(yield* file.readLines).toHaveLength(3);

    yield* publish(reading(11, "2026-12-11T20:00:00.000Z"));
    expect(yield* file.readLines).toHaveLength(4);
  }).pipe(Effect.provide(layer)),
);

it.effect("refreshes every enabled Claude instance each five minutes, and not before", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const { attempts } = yield* start([
      provider({ instanceId: claudeA }),
      provider({ instanceId: claudeB }),
      provider({ instanceId: claudeOff, enabled: false }),
      provider({ instanceId: codexX, driver: "codex" }),
    ]);
    yield* TestClock.adjust(5 * MINUTE - 1_000);
    expect(attempts).toEqual([]);

    yield* TestClock.adjust(1_000);
    expect([...attempts].toSorted()).toEqual([claudeA, claudeB]);

    yield* TestClock.adjust(5 * MINUTE);
    expect([...attempts].toSorted()).toEqual([claudeA, claudeA, claudeB, claudeB]);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps refreshing after a probe fails", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const { attempts, refreshed, failing } = yield* start([
      provider({ instanceId: claudeA }),
      provider({ instanceId: claudeB }),
    ]);
    failing.add(claudeA);
    yield* TestClock.adjust(5 * MINUTE);
    expect(refreshed).toEqual([claudeB]);

    yield* TestClock.adjust(5 * MINUTE);
    expect(attempts).toEqual([claudeA, claudeB, claudeA, claudeB]);
    expect(refreshed).toEqual([claudeB, claudeB]);
  }).pipe(Effect.provide(layer)),
);

it.effect("drops readings older than eight days at start and keeps the rest", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const file = yield* files;
    const kept = [
      sampleLine(NOW - 8 * DAY),
      sampleLine(NOW - 7 * DAY - HOUR),
      sampleLine(NOW - MINUTE, claudeB),
    ];
    yield* file.write(
      [
        sampleLine(NOW - 9 * DAY),
        kept[0],
        "not a reading",
        sampleLine(NOW - 8 * DAY - 1_000),
        kept[1],
        kept[2],
      ].join("\n") + "\n",
    );
    yield* start();
    expect(yield* file.readLines).toEqual(kept);
  }).pipe(Effect.provide(layer)),
);

it.effect("drops readings that age past eight days while the server keeps running", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const file = yield* files;
    const recent = sampleLine(NOW - MINUTE, claudeB);
    yield* file.write(
      [sampleLine(NOW - 8 * DAY), sampleLine(NOW - 7 * DAY - HOUR), recent].join("\n") + "\n",
    );
    const { history } = yield* start();
    expect(yield* file.readLines).toHaveLength(3);

    yield* TestClock.adjust(DAY);
    yield* Effect.yieldNow;
    // Recording queues behind the prune on the write lock, so it returns once the prune is done.
    yield* history.record([]);
    expect(yield* file.readLines).toEqual([recent]);
  }).pipe(Effect.provide(layer)),
);

it.effect("removes a torn last line at start so the next reading starts on its own line", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const file = yield* files;
    const complete = sampleLine(NOW - MINUTE, claudeB);
    yield* file.write(`${complete}\n{"v":1,"at":"2026-12-11T11:5`);
    const { publish } = yield* start();
    yield* publish([provider({ instanceId: claudeA, windows: bothWindows(3, 4) })]);
    const lines = yield* file.readLines;
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(complete);
    expect(parsed(lines)[1]?.instanceId).toBe("claude-a");
    expect((yield* file.read).endsWith("\n")).toBe(true);
  }).pipe(Effect.provide(layer)),
);

it.effect("does not repeat a reading the previous run recorded less than five minutes ago", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const file = yield* files;
    yield* file.write(
      `${sampleLine(NOW - MINUTE, claudeA, [
        { id: "five_hour", usedPercent: 10, resetsAt: FIVE_HOUR_RESET },
        { id: "seven_day", usedPercent: 40, resetsAt: WEEK_RESET },
      ])}\n`,
    );
    const { publish } = yield* start();
    yield* publish([provider({ instanceId: claudeA, windows: bothWindows(10, 40) })]);
    expect(yield* file.readLines).toHaveLength(1);
  }).pipe(Effect.provide(layer)),
);

const readSamples = (stateDir: string, since: Date) =>
  UsageLimitHistory.readUsageLimitSamples(stateDir, since);
const SINCE = DateTime.toDateUtc(DateTime.makeUnsafe(NOW));

it.effect("returns every complete reading and skips a partial last line", () =>
  Effect.gen(function* () {
    const file = yield* files;
    yield* file.write(
      [
        sampleLine(NOW, claudeA),
        sampleLine(NOW + MINUTE, claudeB),
        '{"v":1,"at":"2026-12-11T12:0',
      ].join("\n"),
    );
    expect(yield* readSamples(file.stateDir, SINCE)).toEqual([
      {
        at: iso(NOW),
        instanceId: claudeA,
        account: "me@example.com",
        windows: [{ id: "five_hour", usedPercent: 10, resetsAt: FIVE_HOUR_RESET }],
      },
      {
        at: iso(NOW + MINUTE),
        instanceId: claudeB,
        account: "me@example.com",
        windows: [{ id: "five_hour", usedPercent: 10, resetsAt: FIVE_HOUR_RESET }],
      },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips lines of the wrong shape and keeps the lines around them", () =>
  Effect.gen(function* () {
    const file = yield* files;
    const good = sampleLine(NOW);
    yield* file.write(
      [
        "garbage",
        JSON.stringify({ v: 1, at: iso(NOW), instanceId: "claude-a", account: "x" }),
        JSON.stringify({
          v: 1,
          at: "not a date",
          instanceId: "claude-a",
          account: "x",
          windows: [],
        }),
        JSON.stringify({
          v: 1,
          at: iso(NOW),
          instanceId: "claude-a",
          account: "x",
          windows: [{ id: "five_hour", usedPercent: "10" }],
        }),
        good,
      ].join("\n"),
    );
    const samples = yield* readSamples(file.stateDir, SINCE);
    expect(samples.map((sample) => sample.at)).toEqual([iso(NOW)]);
  }).pipe(Effect.provide(layer)),
);

it.effect("returns readings from `since` on, oldest first, and none when the file is missing", () =>
  Effect.gen(function* () {
    const file = yield* files;
    expect(yield* readSamples(file.stateDir, SINCE)).toEqual([]);

    yield* file.write(
      [NOW - 1_000, NOW, NOW + 1_000].map((atMs) => sampleLine(atMs)).join("\n") + "\n",
    );
    const samples = yield* readSamples(file.stateDir, SINCE);
    expect(samples.map((sample) => sample.at)).toEqual([iso(NOW), iso(NOW + 1_000)]);
  }).pipe(Effect.provide(layer)),
);
