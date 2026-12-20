import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import type { OtlpTraceRecord, TraceSink } from "@t3tools/shared/observability";
import * as BrowserTraceCollector from "../observability/BrowserTraceCollector.ts";
import * as TraceDiagnostics from "./TraceDiagnostics.ts";

function ns(ms: number): string {
  return String(BigInt(ms) * 1_000_000n);
}

function record(input: {
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly startMs: number;
  readonly durationMs: number;
  readonly exit?: { readonly _tag: "Success" | "Failure" | "Interrupted"; readonly cause?: string };
  readonly status?: { readonly code?: string; readonly message?: string };
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly events?: ReadonlyArray<unknown>;
}) {
  return JSON.stringify({
    type: "effect-span",
    name: input.name,
    traceId: input.traceId,
    spanId: input.spanId,
    ...(input.parentSpanId === undefined ? {} : { parentSpanId: input.parentSpanId }),
    sampled: true,
    kind: "internal",
    startTimeUnixNano: ns(input.startMs),
    endTimeUnixNano: ns(input.startMs + input.durationMs),
    durationMs: input.durationMs,
    attributes: input.attributes ?? {},
    events: input.events ?? [],
    links: [],
    ...(input.status === undefined
      ? { exit: input.exit ?? { _tag: "Success" } }
      : { status: input.status }),
  });
}

const traceFilePath = "/tmp/server.trace.ndjson";
const readAt = DateTime.makeUnsafe("2026-05-05T10:00:00.000Z");

function aggregateLines(lines: ReadonlyArray<string>) {
  const aggregator = TraceDiagnostics.makeTraceDiagnosticsAggregator();
  lines.forEach(aggregator.addLine);
  return aggregator.finish({
    traceFilePath,
    scannedFilePaths: TraceDiagnostics.toRotatedTracePaths(traceFilePath, 1),
    readAt,
  });
}

function readTraces(fileSystem: Partial<FileSystem.FileSystem>) {
  return TraceDiagnostics.readTraceDiagnostics({ traceFilePath, maxFiles: 1, readAt }).pipe(
    Effect.provide(TraceDiagnostics.layer.pipe(Layer.provide(FileSystem.layerNoop(fileSystem)))),
  );
}

describe("TraceDiagnostics", () => {
  it.effect("aggregates failures, slow spans, log levels, and parse errors", () =>
    Effect.sync(() => {
      const diagnostics = aggregateLines([
        record({
          name: "server.getConfig",
          traceId: "trace-a",
          spanId: "span-a",
          startMs: 1_000,
          durationMs: 50,
        }),
        "not-json",
        record({
          name: "orchestration.dispatch",
          traceId: "trace-b",
          spanId: "span-b",
          startMs: 2_000,
          durationMs: 1_500,
          exit: { _tag: "Failure", cause: "Provider crashed" },
          events: [
            {
              name: "provider failed",
              timeUnixNano: ns(3_400),
              attributes: { "effect.logLevel": "Error" },
            },
          ],
        }),
        record({
          name: "orchestration.dispatch",
          traceId: "trace-c",
          spanId: "span-c",
          startMs: 4_000,
          durationMs: 250,
          exit: { _tag: "Failure", cause: "Provider crashed" },
        }),
        record({
          name: "git.status",
          traceId: "trace-d",
          spanId: "span-d",
          startMs: 5_000,
          durationMs: 25,
          exit: { _tag: "Interrupted", cause: "Interrupted" },
          events: [
            {
              name: "status delayed",
              timeUnixNano: ns(5_010),
              attributes: { "effect.logLevel": "Warning" },
            },
          ],
        }),
      ]);

      assert.equal(diagnostics.recordCount, 4);
      assert.equal(DateTime.formatIso(diagnostics.readAt), "2026-05-05T10:00:00.000Z");
      assert.equal(
        Option.match(diagnostics.firstSpanAt, {
          onNone: () => null,
          onSome: DateTime.formatIso,
        }),
        "1970-01-01T00:00:01.000Z",
      );
      assert.equal(
        Option.match(diagnostics.lastSpanAt, {
          onNone: () => null,
          onSome: DateTime.formatIso,
        }),
        "1970-01-01T00:00:05.025Z",
      );
      assert.equal(diagnostics.parseErrorCount, 1);
      assert.equal(diagnostics.failureCount, 2);
      assert.equal(diagnostics.interruptionCount, 1);
      assert.equal(diagnostics.slowSpanCount, 1);
      assert.equal(diagnostics.logLevelCounts.Error, 1);
      assert.equal(diagnostics.logLevelCounts.Warning, 1);
      assert.equal(diagnostics.commonFailures[0]?.name, "orchestration.dispatch");
      assert.equal(diagnostics.commonFailures[0]?.count, 2);
      assert.equal(diagnostics.latestFailures[0]?.traceId, "trace-c");
      assert.equal(diagnostics.slowestSpans[0]?.traceId, "trace-b");
      assert.equal(diagnostics.latestWarningAndErrorLogs[0]?.message, "status delayed");
      assert.equal(diagnostics.topSpansByCount[0]?.name, "orchestration.dispatch");
    }),
  );

  it.effect("counts a cascaded failure once under its root cause", () =>
    Effect.sync(() => {
      const diagnostics = aggregateLines([
        record({
          name: "provider.call",
          traceId: "trace-cascade",
          spanId: "span-leaf",
          parentSpanId: "span-middle",
          startMs: 1_000,
          durationMs: 10,
          exit: {
            _tag: "Failure",
            cause: "TypeError: boom\n    at leaf (/repo/leaf.ts:1:1)",
          },
        }),
        record({
          name: "runner.run",
          traceId: "trace-cascade",
          spanId: "span-middle",
          parentSpanId: "span-root",
          startMs: 900,
          durationMs: 100,
          exit: {
            _tag: "Failure",
            cause: "TypeError: boom\n    at runner (/repo/runner.ts:2:2)",
          },
        }),
        record({
          name: "orchestration.dispatch",
          traceId: "trace-cascade",
          spanId: "span-root",
          startMs: 800,
          durationMs: 200,
          exit: {
            _tag: "Failure",
            cause: "TypeError: boom\n    at dispatch (/repo/dispatch.ts:3:3)",
          },
        }),
      ]);

      assert.equal(diagnostics.failureCount, 1);
      assert.equal(diagnostics.commonFailures.length, 1);
      assert.equal(diagnostics.commonFailures[0]?.name, "provider.call");
      assert.equal(diagnostics.commonFailures[0]?.cause, "TypeError: boom");
      assert.equal(diagnostics.commonFailures[0]?.count, 1);
      assert.deepEqual(
        diagnostics.latestFailures.map((failure) => failure.name),
        ["provider.call"],
      );
    }),
  );

  it.effect("keeps long-lived lifecycle spans out of the slow span list", () =>
    Effect.sync(() => {
      const longLived: ReadonlyArray<Parameters<typeof record>[0]> = [
        {
          name: "AcpAdapter.watchPromptInactivity",
          traceId: "trace-wait",
          spanId: "span-wait",
          startMs: 1_000,
          durationMs: 3_600_000,
          exit: { _tag: "Interrupted", cause: "Interrupted" },
        },
        {
          name: "desktop.app",
          traceId: "trace-app",
          spanId: "span-app",
          startMs: 2_000,
          durationMs: 1_800_000,
        },
        {
          name: "CodexInstallation.install",
          traceId: "trace-install",
          spanId: "span-install",
          startMs: 2_100,
          durationMs: 471_000,
        },
        {
          name: "CodexInstallation.acquire",
          traceId: "trace-install",
          spanId: "span-install-child",
          parentSpanId: "span-install",
          startMs: 2_200,
          durationMs: 460_000,
        },
        {
          name: "AntigravityAuth.runSignIn",
          traceId: "trace-signin",
          spanId: "span-signin",
          startMs: 2_200,
          durationMs: 184_000,
        },
        {
          name: "processRunner.runProcessCore",
          traceId: "trace-signin",
          spanId: "span-signin-child",
          parentSpanId: "span-signin",
          startMs: 2_300,
          durationMs: 180_000,
        },
        {
          name: "runBackendProcess",
          traceId: "trace-process",
          spanId: "span-process",
          startMs: 3_000,
          durationMs: 1_700_000,
        },
        {
          name: "desktop.backendProcess.awaitExit",
          traceId: "trace-exit",
          spanId: "span-exit",
          startMs: 4_000,
          durationMs: 1_600_000,
        },
        {
          name: "LoopbackTunnel.serve",
          traceId: "trace-tunnel",
          spanId: "span-tunnel",
          startMs: 5_000,
          durationMs: 1_500_000,
        },
        {
          name: "session/prompt",
          traceId: "trace-prompt",
          spanId: "span-prompt",
          startMs: 6_000,
          durationMs: 1_400_000,
        },
        {
          name: "elicitation/create",
          traceId: "trace-elicitation",
          spanId: "span-elicitation",
          startMs: 6_100,
          durationMs: 288_400,
        },
        {
          name: "AcpAdapter.requestUserInputWithAdmission",
          traceId: "trace-elicitation",
          spanId: "span-elicitation-child",
          parentSpanId: "span-elicitation",
          startMs: 6_105,
          durationMs: 288_390,
        },
        {
          name: "ClaudeAdapter.prompt",
          traceId: "trace-adapter",
          spanId: "span-adapter",
          startMs: 7_000,
          durationMs: 1_300_000,
        },
        {
          name: "runtime.websocket",
          traceId: "trace-upgrade",
          spanId: "span-upgrade",
          startMs: 8_000,
          durationMs: 1_200_000,
          attributes: { "http.response.status_code": 101 },
        },
        {
          name: "ThreadManagementService.waitForThread",
          traceId: "trace-wait-thread",
          spanId: "span-wait-thread",
          startMs: 8_100,
          durationMs: 480_000,
        },
        {
          name: "OrchestratorMcpService.waitForThread",
          traceId: "trace-mcp-wait",
          spanId: "span-mcp-wait",
          startMs: 8_200,
          durationMs: 470_000,
        },
        {
          name: "WechatBridge.receive",
          traceId: "trace-wechat-receive",
          spanId: "span-wechat-receive",
          startMs: 8_300,
          durationMs: 20_000,
        },
        {
          name: "WechatClient.updates",
          traceId: "trace-wechat-updates",
          spanId: "span-wechat-updates",
          startMs: 8_400,
          durationMs: 19_000,
        },
        {
          name: "WechatClient.request",
          traceId: "trace-wechat-poll",
          spanId: "span-wechat-poll",
          startMs: 8_500,
          durationMs: 18_500,
          attributes: { "t3.trace.long_poll": true },
          exit: { _tag: "Failure", cause: "Poll failed" },
        },
        {
          name: "POST",
          traceId: "trace-wechat-http",
          spanId: "span-wechat-http",
          startMs: 8_600,
          durationMs: 18_000,
          attributes: { "url.path": "/ilink/bot/getupdates" },
        },
        {
          name: "subscribeServerConfig",
          traceId: "trace-config-stream",
          spanId: "span-config-stream",
          startMs: 8_700,
          durationMs: 431_000,
          attributes: {
            "rpc.system.name": "effect_rpc",
            "rpc.method": "subscribeServerConfig",
          },
          status: { code: "2", message: "SocketCloseError: 1006" },
        },
        {
          name: "ws.rpc.orchestration.subscribeThread",
          traceId: "trace-thread-stream",
          spanId: "span-thread-stream",
          startMs: 8_800,
          durationMs: 240_000,
          attributes: {
            "rpc.system": "effect-rpc",
            "rpc.method": "orchestration.subscribeThread",
          },
        },
        {
          name: "EnvironmentRpc.subscribe",
          traceId: "trace-env-stream",
          spanId: "span-env-stream",
          startMs: 8_900,
          durationMs: 600_000,
        },
        {
          name: "ws.rpc.sourceControl.toolsSubscribe",
          traceId: "trace-source-control-tools-stream",
          spanId: "span-source-control-tools-stream",
          startMs: 8_950,
          durationMs: 311_621,
          attributes: {
            "rpc.system.name": "effect_rpc",
            "rpc.method": "sourceControl.toolsSubscribe",
          },
        },
        {
          name: "ws.rpc.server.getStorageCleanupReport",
          traceId: "trace-storage-cleanup-stream",
          spanId: "span-storage-cleanup-stream",
          startMs: 8_960,
          durationMs: 2_293,
          attributes: {
            "rpc.system.name": "effect_rpc",
            "rpc.method": "server.getStorageCleanupReport",
          },
        },
        {
          name: "server.getDatabaseStorage",
          traceId: "trace-database-storage-stream",
          spanId: "span-database-storage-stream",
          startMs: 8_970,
          durationMs: 2_293,
          attributes: {
            "rpc.system": "effect-rpc",
            "rpc.method": "server.getDatabaseStorage",
          },
        },
        {
          name: "ws.rpc.terminal.attach",
          traceId: "trace-terminal-attach-stream",
          spanId: "span-terminal-attach-stream",
          startMs: 8_980,
          durationMs: 5_810,
          attributes: {
            "rpc.system.name": "effect_rpc",
            "rpc.method": "terminal.attach",
          },
        },
        {
          name: "ws.rpc.workflows.counts",
          traceId: "trace-workflows-counts-stream",
          spanId: "span-workflows-counts-stream",
          startMs: 8_990,
          durationMs: 42_000,
          attributes: {
            "rpc.system": "effect-rpc",
            "rpc.method": "workflows.counts",
          },
        },
      ];
      const diagnostics = aggregateLines([
        ...longLived.map(record),
        record({
          name: "tool.exec",
          traceId: "trace-request",
          spanId: "span-request",
          startMs: 9_000,
          durationMs: 1_500,
        }),
        record({
          name: "WechatClient.request",
          traceId: "trace-wechat-send",
          spanId: "span-wechat-send",
          startMs: 9_100,
          durationMs: 1_400,
        }),
        // Non-streaming RPC and initial subscription setup handlers stay eligible as slow spans.
        record({
          name: "ws.orchestrationV2.subscribeThread",
          traceId: "trace-subscribe-setup",
          spanId: "span-subscribe-setup",
          startMs: 9_200,
          durationMs: 1_300,
        }),
      ]);

      assert.equal(diagnostics.slowSpanCount, 3);
      assert.deepEqual(
        diagnostics.slowestSpans.map((span) => ({ name: span.name, traceId: span.traceId })),
        [
          { name: "tool.exec", traceId: "trace-request" },
          { name: "WechatClient.request", traceId: "trace-wechat-send" },
          { name: "ws.orchestrationV2.subscribeThread", traceId: "trace-subscribe-setup" },
        ],
      );
      assert.equal(diagnostics.failureCount, 2);
      assert.deepEqual(
        diagnostics.commonFailures.map((failure) => ({
          name: failure.name,
          cause: failure.cause,
          count: failure.count,
        })),
        [
          { name: "subscribeServerConfig", cause: "SocketCloseError: 1006", count: 1 },
          { name: "WechatClient.request", cause: "Poll failed", count: 1 },
        ],
      );
    }),
  );

  it.effect("collapses nested slow spans under their slowest covering ancestor", () =>
    Effect.sync(() => {
      const diagnostics = aggregateLines([
        // Fast HTTP request forks a much longer background preparation span.
        record({
          name: "POST",
          traceId: "trace-nested",
          spanId: "span-http",
          startMs: 1_000,
          durationMs: 96,
        }),
        record({
          name: "AntigravityTextGeneration.runJson",
          traceId: "trace-nested",
          spanId: "span-leaf",
          parentSpanId: "span-text",
          startMs: 3_000,
          durationMs: 8_530,
        }),
        record({
          name: "TextGeneration.generate",
          traceId: "trace-nested",
          spanId: "span-text",
          parentSpanId: "span-prepare",
          startMs: 2_900,
          durationMs: 8_700,
        }),
        // Even through an excluded lifecycle span, a slower ancestor still dominates.
        record({
          name: "nested.inside.prompt",
          traceId: "trace-nested",
          spanId: "span-inner",
          parentSpanId: "span-prompt",
          startMs: 4_000,
          durationMs: 3_500,
        }),
        record({
          name: "session/prompt",
          traceId: "trace-nested",
          spanId: "span-prompt",
          parentSpanId: "span-prepare",
          startMs: 3_500,
          durationMs: 4_000,
        }),
        record({
          name: "ThreadLaunchService.prepareInBackground",
          traceId: "trace-nested",
          spanId: "span-prepare",
          parentSpanId: "span-http",
          startMs: 1_100,
          durationMs: 10_800,
        }),
        // Independent slow siblings under an excluded lifecycle span both stay visible.
        record({
          name: "AntigravityAdapter.prompt",
          traceId: "trace-turn",
          spanId: "span-turn",
          startMs: 20_000,
          durationMs: 60_000,
        }),
        record({
          name: "mcp.tool.first",
          traceId: "trace-turn",
          spanId: "span-tool-1",
          parentSpanId: "span-turn",
          startMs: 21_000,
          durationMs: 2_200,
        }),
        record({
          name: "mcp.tool.second",
          traceId: "trace-turn",
          spanId: "span-tool-2",
          parentSpanId: "span-turn",
          startMs: 25_000,
          durationMs: 1_800,
        }),
        // An async forked child that outlives a slower parent is not enclosed by it.
        record({
          name: "POST",
          traceId: "trace-fork",
          spanId: "span-fork-parent",
          startMs: 30_000,
          durationMs: 2_000,
        }),
        record({
          name: "BackgroundJob.run",
          traceId: "trace-fork",
          spanId: "span-fork-child",
          parentSpanId: "span-fork-parent",
          startMs: 31_900,
          durationMs: 1_500,
        }),
        // Duplicate span lines across rotated boundaries appear once.
        record({
          name: "BackgroundJob.run",
          traceId: "trace-fork",
          spanId: "span-fork-child",
          parentSpanId: "span-fork-parent",
          startMs: 31_900,
          durationMs: 1_500,
        }),
      ]);

      assert.equal(diagnostics.slowSpanCount, 5);
      assert.deepEqual(
        diagnostics.slowestSpans.map((span) => ({
          name: span.name,
          traceId: span.traceId,
          durationMs: span.durationMs,
        })),
        [
          {
            name: "ThreadLaunchService.prepareInBackground",
            traceId: "trace-nested",
            durationMs: 10_800,
          },
          { name: "mcp.tool.first", traceId: "trace-turn", durationMs: 2_200 },
          { name: "POST", traceId: "trace-fork", durationMs: 2_000 },
          { name: "mcp.tool.second", traceId: "trace-turn", durationMs: 1_800 },
          { name: "BackgroundJob.run", traceId: "trace-fork", durationMs: 1_500 },
          { name: "POST", traceId: "trace-nested", durationMs: 96 },
        ],
      );
    }),
  );

  it.effect("streams rotated files into the same result as reading them whole", () =>
    Effect.gen(function* () {
      const files = new Map([
        [
          `${traceFilePath}.1`,
          [
            record({
              name: "server.getConfig",
              traceId: "trace-a",
              spanId: "span-a",
              startMs: 1_000,
              durationMs: 50,
            }),
            "not-json",
            record({
              name: "orchestration.dispatch",
              traceId: "trace-b",
              spanId: "span-b",
              startMs: 2_000,
              durationMs: 1_500,
              exit: { _tag: "Failure", cause: "Provider crashed: café 🔥" },
            }),
            "",
          ].join("\r\n"),
        ],
        [
          traceFilePath,
          [
            record({
              name: "git.status",
              traceId: "trace-c",
              spanId: "span-c",
              startMs: 3_000,
              durationMs: 25,
              exit: { _tag: "Interrupted", cause: "Interrupted" },
              events: [
                {
                  name: "status delayed ⏳",
                  timeUnixNano: ns(3_010),
                  attributes: { "effect.logLevel": "Warning" },
                },
              ],
            }),
            "",
            record({
              name: "orchestration.dispatch",
              traceId: "trace-d",
              spanId: "span-d",
              startMs: 4_000,
              durationMs: 250,
              exit: { _tag: "Failure", cause: "Provider crashed: café 🔥" },
            }),
          ].join("\n"),
        ],
      ]);
      const encoder = new TextEncoder();

      const diagnostics = yield* readTraces({
        stream: (path) =>
          Stream.fromIterable(
            Array.from(encoder.encode(files.get(path)), (byte) => Uint8Array.of(byte)),
          ),
      });

      assert.equal(diagnostics.recordCount, 4);
      assert.deepStrictEqual(
        diagnostics,
        aggregateLines([...files.values()].flatMap((text) => text.split(/\r?\n/))),
      );
    }),
  );

  it.effect("ignores Cause.Done stream completion while still counting real OTLP errors", () =>
    Effect.sync(() => {
      const diagnostics = aggregateLines([
        record({
          name: "orchestration.subscribeCommandOutput",
          traceId: "trace-done",
          spanId: "span-done",
          startMs: 1_000,
          durationMs: 42,
          status: {
            code: "2",
            message: '{"~effect/Cause/Done":"~effect/Cause/Done","_tag":"Done"}',
          },
        }),
        record({
          name: "subscribeServerConfig",
          traceId: "trace-real-err",
          spanId: "span-real-err",
          startMs: 2_000,
          durationMs: 100,
          status: { code: "2", message: "SocketCloseError: 1006" },
        }),
      ]);

      assert.equal(diagnostics.recordCount, 2);
      assert.equal(diagnostics.failureCount, 1);
      assert.equal(diagnostics.commonFailures.length, 1);
      assert.equal(diagnostics.commonFailures[0]?.name, "subscribeServerConfig");
      assert.equal(diagnostics.commonFailures[0]?.cause, "SocketCloseError: 1006");
      assert.deepEqual(
        diagnostics.latestFailures.map((failure) => failure.name),
        ["subscribeServerConfig"],
      );
    }),
  );
});

describe("BrowserTraceCollector", () => {
  it.effect("samples fast routine browser spans only when sampleRoutineSpans is enabled", () =>
    Effect.gen(function* () {
      const makeRecord = (name: string, durationMs: number): OtlpTraceRecord => ({
        type: "otlp-span",
        name,
        kind: "internal",
        traceId: "1".repeat(32),
        spanId: "1".repeat(14) + "01",
        sampled: true,
        startTimeUnixNano: ns(1_000),
        endTimeUnixNano: ns(1_000 + durationMs),
        durationMs,
        attributes: { "t3.trace.routine": true },
        resourceAttributes: {},
        scope: { attributes: {} },
        events: [],
        links: [],
        status: { code: "0" },
      });
      const records = [makeRecord("fast-routine", 2), makeRecord("slow-routine", 15)];

      const sampledNames: string[] = [];
      const sampledSink: TraceSink = {
        filePath: "unused",
        push: (entry) => sampledNames.push(entry.name),
        flush: Effect.void,
        flushSync: () => {},
        close: () => Effect.void,
      };
      yield* BrowserTraceCollector.make(sampledSink, { sampleRoutineSpans: true }).record(records);
      assert.deepStrictEqual(sampledNames, ["slow-routine"]);

      const unsampledNames: string[] = [];
      const unsampledSink: TraceSink = {
        ...sampledSink,
        push: (entry) => unsampledNames.push(entry.name),
      };
      yield* BrowserTraceCollector.make(unsampledSink).record(records);
      assert.deepStrictEqual(unsampledNames, ["fast-routine", "slow-routine"]);
    }),
  );
});
