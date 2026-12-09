// @effect-diagnostics-next-line nodeBuiltinImport:off -- The fixture process must settle within the current TestClock tick.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ExitCode } from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../../processRunner.ts";
import { makeDispatchSummary, toPluginSummary } from "./dispatchSummary.ts";
import document from "./fixtures/summary.json" with { type: "json" };

const hub = { machine: "devbox", account: "biruk" };
const laptop = { machine: "laptop", account: "biruk" };
const cachedCall = { args: ["summary", "show", "--json", "--no-refresh"], timeout: 20_000 };
const refreshingCall = { args: ["summary", "show", "--json"], timeout: 60_000 };
const generatedAt = "2026-12-09T12:00:00Z";
const fixture = JSON.stringify(document);
const unknownCommand = { stdout: "", stderr: "ERROR_CODE=unknown_command\n", code: 1 };
const failed = { stdout: "", stderr: "ERROR_CODE=arg_error\n", code: 1 };

const replyAt = (at: string) => JSON.stringify({ ...document, generated_at: at });
const changed = JSON.stringify({ ...document, pairs: [] });

const projectionInput = {
  ...document,
  attention: [
    {
      level: "urgent",
      kind: "needs-you",
      text: "Pick a rollout window",
      machine: "devbox",
      account: "biruk",
    },
    {
      level: "warn",
      kind: "allowance",
      text: "Team allowance may run out before reset",
      machine: null,
      account: null,
    },
  ],
  allowance: [{ ...document.allowance[0]!, warning: "early" }],
} as const;

describe("dp summary projection", () => {
  it("projects nullable fields and sums work across both machines without carrying the source lists", () => {
    expect(toPluginSummary(projectionInput, hub)).toStrictEqual({
      hub,
      isHub: true,
      generatedAt,
      attention: [
        {
          level: "urgent",
          kind: "needs-you",
          text: "Pick a rollout window",
          machine: "devbox",
          account: "biruk",
        },
        {
          level: "warn",
          kind: "allowance",
          text: "Team allowance may run out before reset",
          machine: null,
          account: null,
        },
      ],
      allowance: [
        {
          accountUuid: "00000000-0000-4000-8000-000000000001",
          organizationName: "Team",
          usedPercentage: 76,
          resetsAt: "2026-12-09T18:00:00Z",
          forecast: "runs-out",
          runsOutAt: "2026-12-09T16:00:00Z",
          warning: "early",
          hoursLeft: 4,
        },
      ],
      pauseCandidates: [
        {
          machine: "devbox",
          account: "biruk",
          initiative: "rollout",
          usdPerHour: 12.5,
          command: "dp pair pause rollout",
        },
        {
          machine: "worker",
          account: "ops",
          initiative: "reporting",
          usdPerHour: 3,
          command: null,
        },
      ],
      counts: { needsYou: 1, openPairs: 2, running: 3, queued: 4 },
      machines: [
        { machine: "devbox", account: "biruk", reachable: true, stale: false, error: null },
        {
          machine: "worker",
          account: null,
          reachable: false,
          stale: true,
          error: "connection timed out",
        },
      ],
    });
  });

  it.each([
    [0, 0, 0, 0],
    [50, 10, 50, 10],
    [51, 11, 50, 10],
  ])(
    "keeps the first rows when dp sends %i attention and %i pause candidates",
    (attention, pauses, expectedAttention, expectedPauses) => {
      const result = toPluginSummary(
        {
          ...projectionInput,
          attention: Array.from({ length: attention }, (_, index) => ({
            ...projectionInput.attention[0],
            text: `Attention ${index}`,
          })),
          pause_candidates: Array.from({ length: pauses }, (_, index) => ({
            ...document.pause_candidates[0]!,
            initiative: `initiative-${index}`,
          })),
        },
        laptop,
      );
      expect(result.attention.map(({ text }) => text)).toStrictEqual(
        Array.from({ length: expectedAttention }, (_, index) => `Attention ${index}`),
      );
      expect(result.pauseCandidates.map(({ initiative }) => initiative)).toStrictEqual(
        Array.from({ length: expectedPauses }, (_, index) => `initiative-${index}`),
      );
    },
  );
});

type Reply = string | { stdout: string; stderr: string; code: number };
type SummaryOptions = Parameters<typeof makeDispatchSummary>[0];

const setup = Effect.fn("DispatchSummaryTest.setup")(function* (
  replies: ReadonlyArray<Reply>,
  options: { readonly installed?: boolean; readonly gateCall?: number } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dispatch-summary-" });
  const dp = `${dir}/dp`;
  let installed = false;
  const install = Effect.fn("DispatchSummaryTest.install")(function* () {
    yield* fs.copyFile(`${import.meta.dirname}/../runs/fixtures/fake-dp.sh`, dp);
    yield* fs.chmod(dp, 0o755);
    installed = true;
  });
  yield* install();
  const dpInfo = yield* fs.stat(dp);
  if (options.installed === false) {
    yield* fs.remove(dp);
    installed = false;
  }
  const lookups: string[] = [];
  const missingPath = FileSystem.makeNoop({}).stat;
  // File lookup and the fixture process settle on the test clock's current tick.
  const fileSystem = FileSystem.makeNoop({
    stat: (path) =>
      Effect.suspend(() => {
        lookups.push(path);
        return path === dp && installed ? Effect.succeed(dpInfo) : missingPath(path);
      }),
  });

  for (const [index, reply] of replies.entries()) {
    const prefix = `${dir}/${index + 1}`;
    yield* fs.writeFileString(`${prefix}.out`, typeof reply === "string" ? reply : reply.stdout);
    if (typeof reply !== "string") {
      yield* fs.writeFileString(`${prefix}.err`, reply.stderr);
      yield* fs.writeFileString(`${prefix}.code`, String(reply.code));
    }
  }
  yield* fs.writeFileString(`${dir}/next`, "1\n");

  const warnings: unknown[] = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  const calls: Array<{ readonly args: ReadonlyArray<string>; readonly timeout: number }> = [];
  const gate = yield* Deferred.make<void>();
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.gen(function* () {
        calls.push({
          args: input.args,
          timeout: Duration.toMillis(Duration.fromInputUnsafe(input.timeout!)),
        });
        if (calls.length === options.gateCall) yield* Deferred.await(gate);
        const result = NodeChildProcess.spawnSync(input.command, input.args, {
          cwd: input.cwd,
          env: input.env,
          encoding: "utf8",
        });
        if (result.error !== undefined) {
          return yield* new ProcessRunner.ProcessSpawnError({
            command: input.command,
            argumentCount: input.args.length,
            cause: result.error,
          });
        }
        return {
          stdout: result.stdout,
          stderr: result.stderr,
          code: result.status === null ? null : ExitCode(result.status),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });

  const start = Effect.fn("DispatchSummaryTest.start")(function* (
    summary: SummaryOptions = { identity: laptop },
  ) {
    const source = yield* makeDispatchSummary(summary).pipe(
      Effect.provideService(HostProcess.HomeDirectory, dir),
      Effect.provideService(HostProcess.Environment, {
        PATH: `${dir}:/usr/bin:/bin`,
        FAKE_DP_DIR: dir,
      }),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
    const changes = yield* Queue.unbounded<void>();
    yield* source.changes.pipe(
      Stream.runForEach(() => Queue.offer(changes, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust(0);
    return { current: source.current, changes };
  });
  return {
    start,
    calls,
    warnings,
    lookups,
    install: install(),
    release: Deferred.succeed(gate, undefined),
  };
});

it.layer(NodeServices.layer)("dispatch summary polling", (it) => {
  it.effect.each([
    ["machine", laptop],
    ["account", { machine: "devbox", account: "ops" }],
  ] as const)("sticks to cached reads when the %s differs", ([, identity]) =>
    Effect.gen(function* () {
      const h = yield* setup(Array.from({ length: 11 }, () => fixture));
      const source = yield* h.start({ identity });
      expect(yield* source.current).toMatchObject({ hub, isHub: false });
      expect(h.calls).toEqual([cachedCall]);
      yield* TestClock.adjust(59_999);
      expect(h.calls).toHaveLength(1);
      yield* TestClock.adjust(1);
      expect(h.calls).toEqual([cachedCall, cachedCall]);
      yield* TestClock.adjust("9 minutes");
      expect(h.calls).toEqual(Array.from({ length: 11 }, () => cachedCall));
    }),
  );

  it.effect(
    "uses the short hostname and OS user by default, refreshing at discovery and ten minutes",
    () =>
      Effect.gen(function* () {
        const localHub = {
          machine: NodeOS.hostname().split(".")[0]!,
          account: NodeOS.userInfo().username,
        };
        const localFixture = JSON.stringify({ ...document, hub: localHub });
        const h = yield* setup(Array.from({ length: 13 }, () => localFixture));
        const source = yield* h
          .start({})
          .pipe(Effect.provideService(HostProcess.Hostname, `${localHub.machine}.example.test`));
        expect(yield* source.current).toMatchObject({ hub: localHub, isHub: true });
        expect(h.calls).toEqual([cachedCall, refreshingCall]);
        yield* TestClock.adjust(599_999);
        expect(h.calls).toEqual([
          cachedCall,
          refreshingCall,
          ...Array.from({ length: 9 }, () => cachedCall),
        ]);
        yield* TestClock.adjust(1);
        expect(h.calls.slice(-2)).toEqual([cachedCall, refreshingCall]);
        expect(h.calls).toHaveLength(13);
      }),
  );

  it.effect("uses cached reads after another account becomes the hub", () =>
    Effect.gen(function* () {
      const moved = JSON.stringify({ ...document, hub: laptop });
      const h = yield* setup([fixture, fixture, moved, moved]);
      const source = yield* h.start({ identity: hub, refreshInterval: "2 minutes" });
      yield* TestClock.adjust("2 minutes");
      expect(h.calls).toEqual([cachedCall, refreshingCall, cachedCall, cachedCall]);
      expect(yield* source.current).toMatchObject({ hub: laptop, isHub: false });
    }),
  );

  it.effect("serializes due reads while a hub refresh is in progress", () =>
    Effect.gen(function* () {
      const h = yield* setup([fixture, fixture, changed], { gateCall: 2 });
      const source = yield* h.start({ identity: hub });
      expect(h.calls).toEqual([cachedCall, refreshingCall]);
      yield* TestClock.adjust("1 minute");
      expect(h.calls).toEqual([cachedCall, refreshingCall]);

      yield* h.release;
      yield* TestClock.adjust(0);
      expect(h.calls).toEqual([cachedCall, refreshingCall, cachedCall]);
      expect(yield* source.current).toMatchObject({ counts: { openPairs: 0 } });
    }),
  );

  it.effect(
    "suppresses equal, backward and sub-five-minute timestamps until five minutes from the last publication",
    () =>
      Effect.gen(function* () {
        const h = yield* setup([
          fixture,
          fixture,
          replyAt("2026-12-09T11:54:00Z"),
          replyAt("2026-12-09T12:02:00Z"),
          replyAt("2026-12-09T12:04:59.999Z"),
          replyAt("2026-12-09T12:05:00Z"),
        ]);
        const source = yield* h.start();
        yield* Queue.take(source.changes);
        yield* TestClock.adjust("4 minutes");
        expect(h.calls).toHaveLength(5);
        expect(yield* Queue.size(source.changes)).toBe(0);
        expect(yield* source.current).toMatchObject({ generatedAt });
        yield* TestClock.adjust("1 minute");
        expect(h.calls).toHaveLength(6);
        expect(yield* Queue.size(source.changes)).toBe(1);
        expect(yield* source.current).toMatchObject({ generatedAt: "2026-12-09T12:05:00Z" });
      }),
  );

  it.effect("publishes content changes even when the timestamp stays the same", () =>
    Effect.gen(function* () {
      const h = yield* setup([fixture, changed]);
      const source = yield* h.start();
      yield* Queue.take(source.changes);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.size(source.changes)).toBe(1);
      expect(yield* source.current).toMatchObject({ generatedAt, counts: { openPairs: 0 } });
    }),
  );

  it.effect("reads Go null lists and nullable allowance fields with extra keys present", () =>
    Effect.gen(function* () {
      const h = yield* setup([
        JSON.stringify({
          ...document,
          attention: null,
          needs_you: null,
          pairs: null,
          work: [{ running: null, queued: null }],
          allowance: [
            {
              account_uuid: "no-reading",
              organization_name: null,
              used_percentage: null,
              resets_at: null,
              forecast: { state: "no-reading", runs_out_at: null, ignored: true },
              warning: "none",
              hours_left: null,
            },
          ],
          pause_candidates: null,
          machines: null,
          extra: { unreadFormat: true },
        }),
      ]);
      const source = yield* h.start();
      expect(yield* source.current).toStrictEqual({
        hub,
        isHub: false,
        generatedAt,
        attention: [],
        pauseCandidates: [],
        machines: [],
        allowance: [
          {
            accountUuid: "no-reading",
            organizationName: null,
            usedPercentage: null,
            resetsAt: null,
            forecast: "no-reading",
            runsOutAt: null,
            warning: "none",
            hoursLeft: null,
          },
        ],
        counts: { needsYou: 0, openPairs: 0, running: 0, queued: 0 },
      });
    }),
  );

  it.effect("logs missing dp once, then discovers an installation at the ten-minute retry", () =>
    Effect.gen(function* () {
      const h = yield* setup([fixture], { installed: false });
      const source = yield* h.start();
      expect(yield* source.current).toBeNull();
      expect(h.warnings).toHaveLength(1);
      const lookups = h.lookups.length;
      yield* TestClock.adjust("10 minutes");
      expect(h.lookups).toHaveLength(2 * lookups);
      expect(h.warnings).toHaveLength(1);
      yield* h.install;
      yield* TestClock.adjust(599_999);
      expect(h.lookups).toHaveLength(2 * lookups);
      expect(h.calls).toEqual([]);
      yield* TestClock.adjust(1);
      expect(h.calls).toEqual([cachedCall]);
      expect(yield* source.current).toMatchObject({ generatedAt, isHub: false });
    }),
  );

  it.effect.each([
    ["unknown command", unknownCommand],
    ["wrong envelope type", JSON.stringify({ ...document, type: "pair-status" })],
    ["unsupported envelope version", JSON.stringify({ ...document, v: 2 })],
    ["missing envelope metadata", JSON.stringify({ ...document, v: undefined })],
    ["empty stdout", ""],
    ["malformed JSON", "{"],
    ["missing required hub", JSON.stringify({ ...document, hub: undefined })],
    ["malformed timestamp", replyAt("not a timestamp")],
    [
      "malformed row",
      JSON.stringify({ ...document, attention: [{ ...document.attention[0], level: "critical" }] }),
    ],
  ] as const)("backs off and logs once for %s until a good read", ([, reply]) =>
    Effect.gen(function* () {
      const h = yield* setup([reply, reply, fixture, reply]);
      const source = yield* h.start();
      expect(yield* source.current).toBeNull();
      expect(h.warnings).toHaveLength(1);
      yield* TestClock.adjust(599_999);
      expect(h.calls).toEqual([cachedCall]);
      yield* TestClock.adjust(1);
      expect(h.calls).toEqual([cachedCall, cachedCall]);
      expect(yield* source.current).toBeNull();
      expect(h.warnings).toHaveLength(1);
      expect(yield* Queue.size(source.changes)).toBe(0);
      yield* TestClock.adjust("10 minutes");
      expect(h.calls).toEqual([cachedCall, cachedCall, cachedCall]);
      expect(yield* source.current).toMatchObject({ generatedAt });
      expect(yield* Queue.size(source.changes)).toBe(1);
      yield* TestClock.adjust("1 minute");
      expect(h.calls).toEqual([cachedCall, cachedCall, cachedCall, cachedCall]);
      expect(h.warnings).toHaveLength(2);
    }),
  );

  it.effect(
    "keeps the last good read until the exact expiry during failed reads, then recovers",
    () =>
      Effect.gen(function* () {
        const h = yield* setup([fixture, failed, failed, fixture]);
        const source = yield* h.start({ identity: laptop, pollInterval: "13 minutes" });
        yield* Queue.take(source.changes);
        yield* TestClock.adjust(1_799_999);
        expect(h.calls).toEqual([cachedCall, cachedCall, cachedCall]);
        expect(yield* source.current).toMatchObject({ generatedAt, counts: { needsYou: 1 } });
        expect(yield* Queue.size(source.changes)).toBe(0);
        yield* TestClock.adjust(1);
        expect(h.calls).toHaveLength(3);
        expect(yield* source.current).toBeNull();
        expect(yield* Queue.size(source.changes)).toBe(1);
        yield* TestClock.adjust("9 minutes");
        expect(yield* source.current).toMatchObject({ generatedAt, counts: { needsYou: 1 } });
        expect(yield* Queue.size(source.changes)).toBe(2);
      }),
  );

  it.effect(
    "renews the retention deadline on an unchanged success and cancels the earlier expiry",
    () =>
      Effect.gen(function* () {
        const h = yield* setup([fixture, failed, fixture, failed, failed, failed]);
        const source = yield* h.start({ identity: laptop, keepLastGood: "4 minutes" });
        yield* Queue.take(source.changes);
        yield* TestClock.adjust(359_999);
        expect(yield* source.current).toMatchObject({ generatedAt });
        expect(yield* Queue.size(source.changes)).toBe(0);
        yield* TestClock.adjust(1);
        expect(yield* source.current).toBeNull();
        expect(yield* Queue.size(source.changes)).toBe(1);
      }),
  );
});
