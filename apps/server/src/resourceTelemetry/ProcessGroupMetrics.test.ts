import { assert, describe, it } from "@effect/vitest";
import type { ResourceTelemetryProcess, ResourceTelemetrySnapshot } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Metric from "effect/Metric";
import * as References from "effect/References";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as ProcessGroupMetrics from "./ProcessGroupMetrics.ts";
import * as ResourceTelemetry from "./ResourceTelemetry.ts";

const { groupProcesses } = ProcessGroupMetrics;

const process = (
  pid: number,
  ppid: number,
  name: string,
  category: ResourceTelemetryProcess["category"] = "server-child",
  command = name,
) =>
  ({
    identity: { pid, startTimeMs: 1 },
    ppid,
    name,
    command,
    category,
    residentBytes: pid * 1_000,
    cpuPercent: pid,
  }) as ResourceTelemetryProcess;

describe("groupProcesses", () => {
  it("sums each direct child of the server with its whole subtree", () => {
    const totals = groupProcesses([
      process(10, 1, "node", "server"),
      process(11, 10, "t3-resource-mon", "resource-monitor"),
      process(20, 10, "claude"),
      process(21, 20, "bash"),
      process(22, 21, "cargo"),
      process(30, 10, "codex"),
      process(40, 10, "zsh"),
      process(50, 10, "chrome-headless"),
      process(60, 10, "git", "server-child", "git checkout claude/fix"),
      process(70, 99, "orphan"),
      // An older Claude package runs as a script under node.
      process(
        80,
        10,
        "node",
        "server-child",
        "node /opt/node_modules/@anthropic-ai/claude-code/cli.js",
      ),
      process(90, 10, "node", "server-child", "node /srv/tools/report.js"),
    ]);

    assert.deepStrictEqual(Object.fromEntries(totals), {
      server: { residentBytes: 10_000, cpuPercent: 10, count: 1 },
      "resource-monitor": { residentBytes: 11_000, cpuPercent: 11, count: 1 },
      // The agent's shell and the build it ran belong to the agent, not the terminal group.
      claude: { residentBytes: 143_000, cpuPercent: 143, count: 4 },
      codex: { residentBytes: 30_000, cpuPercent: 30, count: 1 },
      terminal: { residentBytes: 40_000, cpuPercent: 40, count: 1 },
      browser: { residentBytes: 50_000, cpuPercent: 50, count: 1 },
      // `git` whose arguments mention claude, a parentless process, and a node script.
      other: { residentBytes: 220_000, cpuPercent: 220, count: 3 },
    });
  });

  it("attributes children of the ProcessLauncher helper to their own groups", () => {
    const totals = groupProcesses(
      [
        process(100, 1, "node", "server"),
        process(101, 100, "node", "server-child", "node -e proxy"),
        process(102, 101, "claude", "server-child", "claude --print"),
        process(103, 102, "git", "server-child", "git status"),
        process(104, 101, "codex", "server-child", "codex app-server"),
        process(105, 101, "chrome-headless", "server-child", "chrome-headless"),
      ],
      101,
    );

    assert.deepStrictEqual(Object.fromEntries(totals), {
      server: { residentBytes: 100_000, cpuPercent: 100, count: 1 },
      other: { residentBytes: 101_000, cpuPercent: 101, count: 1 },
      claude: { residentBytes: 205_000, cpuPercent: 205, count: 2 },
      codex: { residentBytes: 104_000, cpuPercent: 104, count: 1 },
      browser: { residentBytes: 105_000, cpuPercent: 105, count: 1 },
    });
  });

  it("ignores a reused launcher PID whose parent is not the server", () => {
    const totals = groupProcesses(
      [
        process(100, 1, "node", "server"),
        process(102, 100, "claude", "server-child", "claude --print"),
        process(101, 102, "bash", "server-child", "bash"),
        process(103, 101, "codex", "server-child", "codex --help"),
      ],
      101,
    );

    assert.deepStrictEqual(Object.fromEntries(totals), {
      server: { residentBytes: 100_000, cpuPercent: 100, count: 1 },
      claude: { residentBytes: 306_000, cpuPercent: 306, count: 3 },
    });
  });
});

describe("ProcessGroupMetrics.layer", () => {
  const notRunning = new ResourceTelemetry.ResourceTelemetryRefreshFailed({
    operation: "refresh",
    cause: new Error("Resource monitor is unavailable: sidecar is not running"),
  });
  const logsAfter = (
    refresh: ResourceTelemetry.ResourceTelemetry["Service"]["refresh"],
    afterStart: Effect.Effect<void>,
  ) => {
    const logs: Array<string> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      logs.push(`${logLevel.toUpperCase()} ${String([message].flat()[0])}`);
    });
    const telemetry = { refresh } as unknown as ResourceTelemetry.ResourceTelemetry["Service"];
    return Effect.gen(function* () {
      yield* Layer.build(
        ProcessGroupMetrics.layer.pipe(
          Layer.provide(Layer.succeed(ResourceTelemetry.ResourceTelemetry, telemetry)),
          Layer.provide(
            ServerConfig.layer({
              otlpMetricsUrl: "http://localhost:4318/v1/metrics",
            } as ServerConfig.ServerConfig["Service"]),
          ),
        ),
      );
      yield* afterStart;
      return logs;
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          Logger.layer([logger], { mergeWithExisting: false }),
          Layer.succeed(References.MinimumLogLevel, "Debug"),
        ),
      ),
    );
  };
  const emptySnapshot = { processes: [] } as unknown as ResourceTelemetrySnapshot;

  it.effect("logs the first failed sample and the recovery, not every repeat", () =>
    Effect.gen(function* () {
      const outcomes = yield* Ref.make<ReadonlyArray<"fail" | "ok">>(["fail", "fail", "ok"]);
      const refresh = Ref.modify(outcomes, ([next = "ok", ...rest]) => [next, rest] as const).pipe(
        Effect.flatMap((next) =>
          next === "fail" ? Effect.fail(notRunning) : Effect.succeed(emptySnapshot),
        ),
      );
      const logs = yield* logsAfter(refresh, TestClock.adjust("3 minutes"));
      assert.deepStrictEqual(logs, [
        "WARN process group metrics are not exported: sample failed",
        "DEBUG process group metrics sample failed",
        "INFO process group metrics sample recovered",
      ]);
    }),
  );

  it.effect("does not report the sidecar as failed while it is still starting", () =>
    Effect.gen(function* () {
      // The sidecar answers once its handshake completes, a few seconds after the server starts.
      const refresh = Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          now >= 5_000 ? Effect.succeed(emptySnapshot) : Effect.fail(notRunning),
        ),
      );
      const logs = yield* logsAfter(refresh, TestClock.adjust("1 minute"));
      assert.deepStrictEqual(logs, []);
    }),
  );

  it.effect("exports launcher-spawned children under their provider groups", () =>
    Effect.gen(function* () {
      const snapshot = {
        processes: [
          process(100, 1, "node", "server"),
          process(101, 100, "node", "server-child", "node -e proxy"),
          process(102, 101, "claude", "server-child", "claude --print"),
          process(103, 102, "git", "server-child", "git status"),
          process(104, 101, "codex", "server-child", "codex app-server"),
        ],
      } as unknown as ResourceTelemetrySnapshot;
      const telemetry = {
        refresh: Effect.succeed(snapshot),
      } as unknown as ResourceTelemetry.ResourceTelemetry["Service"];

      yield* Layer.build(
        ProcessGroupMetrics.layer.pipe(
          Layer.provide(Layer.succeed(ResourceTelemetry.ResourceTelemetry, telemetry)),
          Layer.provide(
            Layer.succeed(ProcessLauncher.ProcessLauncher, {
              currentPid: Effect.succeed(101),
            }),
          ),
          Layer.provide(
            ServerConfig.layer({
              otlpMetricsUrl: "http://localhost:4318/v1/metrics",
            } as ServerConfig.ServerConfig["Service"]),
          ),
        ),
      );

      yield* TestClock.adjust("1 minute");

      const snapshots = yield* Metric.snapshot;
      const gaugeValue = (id: string, group: string) => {
        const entry = snapshots.find(
          (item) => item.id === id && item.attributes?.["group"] === group,
        );
        return entry?.type === "Gauge" ? entry.state.value : undefined;
      };

      assert.strictEqual(gaugeValue("t3_process_group_count", "claude"), 2);
      assert.strictEqual(gaugeValue("t3_process_group_resident_bytes", "claude"), 205_000);
      assert.strictEqual(gaugeValue("t3_process_group_cpu_percent", "claude"), 205);
      assert.strictEqual(gaugeValue("t3_process_group_count", "codex"), 1);
      assert.strictEqual(gaugeValue("t3_process_group_count", "other"), 1);
    }),
  );
});
