import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpEnvironmentTarget } from "@t3tools/contracts/orchestratorMcp";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as TestClock from "effect/testing/TestClock";

import * as MemoryMonitor from "../../../resourceTelemetry/memoryMonitor/MemoryMonitor.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import * as McpCallBudget from "../../McpCallBudget.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { MemoryToolkit } from "./tools.ts";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

const fnv1a = (text: string) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
};

describe("MemoryToolkit MCP contract", () => {
  const TOOL_NAMES = ["memory_inspect_host", "memory_stop_run"] as const;

  it("advertises Truly Free MCP titles, honest hints, strict schemas and described properties", () => {
    const summary: Record<string, unknown> = {};
    for (const name of TOOL_NAMES) {
      expect(name).toMatch(/^[a-z]+_[a-z]+_[a-z_]+$/);
      expect(name.length).toBeLessThanOrEqual(64);
      const tool = MemoryToolkit.tools[name];
      const description = Tool.getDescription(tool) ?? "";
      expect(description.length).toBeGreaterThan(80);
      expect(description.length).toBeLessThan(1500);
      expect(Tool.getStrictMode(tool)).toBe(true);

      const schema = advertisedJsonSchema(tool) as {
        additionalProperties?: unknown;
        properties?: Record<string, { description?: string }>;
      };
      expect(schema.additionalProperties, name).toBe(false);
      const parameters: unknown = tool.parametersSchema;
      if (
        Predicate.hasProperty(parameters, "fields") &&
        Predicate.hasProperty(parameters.fields, "environmentId")
      ) {
        expect(parameters.fields.environmentId, name).toBe(OrchestratorMcpEnvironmentTarget);
      }
      for (const [key, prop] of Object.entries(schema.properties ?? {})) {
        if (key !== "environmentId") {
          expect(typeof prop.description, `${name}.${key}`).toBe("string");
        }
      }
      summary[name] = {
        title: Context.getOrUndefined(tool.annotations, Tool.Title),
        readOnly: Context.get(tool.annotations, Tool.Readonly),
        destructive: Context.get(tool.annotations, Tool.Destructive),
        idempotent: Context.get(tool.annotations, Tool.Idempotent),
        openWorld: Context.get(tool.annotations, Tool.OpenWorld),
        description: fnv1a(description),
      };
    }
    expect(summary).toEqual({
      memory_inspect_host: {
        title: "Inspect host memory",
        readOnly: true,
        destructive: false,
        idempotent: true,
        openWorld: false,
        description: fnv1a(Tool.getDescription(MemoryToolkit.tools.memory_inspect_host) ?? ""),
      },
      memory_stop_run: {
        title: "Stop an agent memory run",
        readOnly: false,
        destructive: true,
        idempotent: true,
        openWorld: false,
        description: fnv1a(Tool.getDescription(MemoryToolkit.tools.memory_stop_run) ?? ""),
      },
    });
  });

  it("rejects unknown input keys strictly", () => {
    const decodeInspect = Schema.decodeUnknownSync(
      Schema.toCodecJson(MemoryToolkit.tools.memory_inspect_host.parametersSchema),
    );
    expect(() => decodeInspect({ bogusKey: 1 }, { onExcessProperty: "error" })).toThrow(/bogusKey/);
  });
});

const threadId = ThreadId.make("thread:demo");

type FakeProcess = {
  readonly pid: number;
  readonly ppid: number;
  readonly startedAtMicros: number;
  readonly memoryBytes: number;
  readonly args: ReadonlyArray<string>;
};

const DEFAULT_PROCESSES: ReadonlyArray<FakeProcess> = [
  { pid: 100, ppid: 1, startedAtMicros: 1_000_000, memoryBytes: 300 * MiB, args: ["claude"] },
  {
    pid: 101,
    ppid: 100,
    startedAtMicros: 2_000_000,
    memoryBytes: 5 * GiB,
    args: ["vp", "test", "run"],
  },
  {
    pid: 102,
    ppid: 100,
    startedAtMicros: 3_000_000,
    memoryBytes: 400 * MiB,
    args: ["tsgo", "--lsp", "--stdio"],
  },
];

const makeLayer = (
  signaled: Array<string>,
  notes: Array<{ readonly threadId: ThreadId; readonly text: string }>,
  options: {
    readonly mode?: "off" | "warn" | "limit";
    readonly availableBytes?: number;
    readonly pressure?: "none" | "elevated" | "severe";
    readonly processes?: ReadonlyArray<FakeProcess>;
    /** Live start times the probe reads before signalling; defaults to the sampled ones. */
    readonly liveStartTimes?: () => ReadonlyMap<number, number>;
    /** Completed when a scan ends with a Tandem pill ping (severe pressure always pings). */
    readonly pinged?: Deferred.Deferred<void>;
  } = {},
) => {
  const processes = options.processes ?? DEFAULT_PROCESSES;
  const sampledStartTimes = new Map(processes.map((entry) => [entry.pid, entry.startedAtMicros]));
  return MemoryMonitor.layerWithThreads(
    Effect.succeed({
      titles: () => Effect.succeed(new Map([[threadId, "Run tests"]])),
      notify: (note) =>
        Effect.sync(() => void notes.push({ threadId: note.threadId, text: note.text })),
      pingPill: () =>
        options.pinged === undefined ? Effect.void : Deferred.succeed(options.pinged, undefined),
    }),
  ).pipe(
    Layer.provide(ServerSettingsService.layerTest({ memoryMonitorMode: options.mode ?? "off" })),
    Layer.provide(
      Layer.succeed(AgentScope, {
        ...AgentScope.defaultValue(),
        processes: {
          roots: new Map([[100, { agent: "claude", threadId, registeredAt: 10_000 }]]),
          register: () => () => {},
        },
      }),
    ),
    Layer.provide(
      Layer.succeed(
        MemoryMonitor.MemoryMonitorProbes,
        Effect.succeed({
          sampleHost: Effect.succeed({
            totalBytes: 36 * GiB,
            availableBytes: options.availableBytes ?? 6 * GiB,
            swapTotalBytes: 8 * GiB,
            swapUsedBytes: 5 * GiB,
            pressure: options.pressure ?? "elevated",
          }),
          sampleProcesses: Effect.succeed(processes),
          readStartTimes: (pids) =>
            Effect.sync(() => {
              const live = options.liveStartTimes?.() ?? sampledStartTimes;
              return new Map(pids.flatMap((pid) => (live.has(pid) ? [[pid, live.get(pid)!]] : [])));
            }),
          signalProcess: (pid, signal) => {
            signaled.push(`${signal}:${pid}`);
            return true;
          },
        }),
      ),
    ),
    Layer.provide(McpCallBudget.layer),
    Layer.provide(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env:local"),
        capabilities: new Set<McpInvocationContext.McpCapability>(),
        issuedAt: 0,
        requestNamespace: "test",
        thread: undefined,
        client: undefined,
      }),
    ),
  );
};

it.layer(NodeServices.layer)("MemoryMonitor service", (it) => {
  it.effect("inspects host + threads and stops only stoppable agent runs with idempotency", () =>
    Effect.gen(function* () {
      const signaled: Array<string> = [];
      const notes: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];

      const layer = makeLayer(signaled, notes);

      yield* Effect.gen(function* () {
        const monitor = yield* MemoryMonitor.MemoryMonitor;
        const seen = yield* monitor.inspect({ detail: "full" });
        expect(seen.host.availableBytes).toBe(6 * GiB);
        expect(seen.host.swapUsedBytes).toBe(5 * GiB);
        expect(seen.threads).toHaveLength(1);
        expect(seen.threads[0]!.title).toBe("Run tests");
        expect(seen.topCommands[0]!.kind).toBe("test");
        expect(seen.topCommands[0]!.processes).toHaveLength(1);

        // Refuses to stop helper server.
        const helperStop = yield* monitor.stopRun({
          threadId,
          runId: "102:3000000",
        });
        expect(helperStop.stopped).toBe(false);
        expect(helperStop.message).toContain("helper");

        // Stops test run and deduplicates retries with the same idempotencyKey.
        const firstStop = yield* monitor.stopRun({
          threadId,
          runId: "101:2000000",
          reason: "too much RAM",
          idempotencyKey: "k-1",
        });
        expect(firstStop.stopped).toBe(true);
        expect(firstStop.freedBytesEstimate).toBe(5 * GiB);
        expect(signaled).toContain("SIGTERM:101");

        const retryStop = yield* monitor.stopRun({
          threadId,
          runId: "101:2000000",
          idempotencyKey: "k-1",
        });
        expect(retryStop.deduplicated).toBe(true);
        expect(signaled.filter((s) => s === "SIGTERM:101")).toHaveLength(1);
      }).pipe(Effect.provide(layer));
    }),
  );
  it.effect("finishes escalation and the thread note after the stop request returns", () =>
    Effect.gen(function* () {
      const signaled: Array<string> = [];
      const notes: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
      yield* Effect.gen(function* () {
        const monitor = yield* MemoryMonitor.MemoryMonitor;
        // A request handler's fiber ends as soon as it answers.
        const request = yield* Effect.forkChild(
          monitor.stopRun({ threadId, runId: "101:2000000", reason: "too much RAM" }),
        );
        expect((yield* Fiber.join(request)).stopped).toBe(true);
        yield* TestClock.adjust("5 seconds");
        expect(signaled).toContain("SIGKILL:101");
        expect(notes.map((note) => note.text).join("\n")).toContain("stopped");
      }).pipe(Effect.provide(makeLayer(signaled, notes)));
    }),
  );

  it.effect("never answers a stop with another run's idempotent result", () =>
    Effect.gen(function* () {
      const signaled: Array<string> = [];
      const notes: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
      yield* Effect.gen(function* () {
        const monitor = yield* MemoryMonitor.MemoryMonitor;
        yield* monitor.stopRun({ threadId, runId: "101:2000000", idempotencyKey: "shared" });
        const other = yield* monitor.stopRun({
          threadId,
          runId: "102:3000000",
          idempotencyKey: "shared",
        });
        expect(other.deduplicated).toBeUndefined();
        expect(other.runId).toBe("102:3000000");
      }).pipe(Effect.provide(makeLayer(signaled, notes)));
    }),
  );
  it.effect("limit mode auto-stops only test, build and dev-server runs", () =>
    Effect.gen(function* () {
      const signaled: Array<string> = [];
      const notes: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
      const pinged = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        yield* MemoryMonitor.MemoryMonitor;
        yield* Deferred.await(pinged);
        expect(signaled).toContain("SIGTERM:103");
        expect(signaled.some((entry) => entry.endsWith(":101"))).toBe(false);
      }).pipe(
        Effect.provide(
          makeLayer(signaled, notes, {
            mode: "limit",
            pinged,
            pressure: "severe",
            availableBytes: 2 * GiB,
            processes: [
              DEFAULT_PROCESSES[0]!,
              {
                pid: 101,
                ppid: 100,
                startedAtMicros: 2_000_000,
                memoryBytes: 6 * GiB,
                args: ["node", "/tmp/node_modules/@playwright/mcp/cli.js"],
              },
              {
                pid: 103,
                ppid: 100,
                startedAtMicros: 4_000_000,
                memoryBytes: 3 * GiB,
                args: ["vp", "test", "run"],
              },
            ],
          }),
        ),
      );
    }),
  );

  it.effect("limit mode never auto-stops a generic command run", () =>
    Effect.gen(function* () {
      const signaled: Array<string> = [];
      const notes: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
      const pinged = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        yield* MemoryMonitor.MemoryMonitor;
        yield* Deferred.await(pinged);
        expect(signaled).toEqual([]);
      }).pipe(
        Effect.provide(
          makeLayer(signaled, notes, {
            mode: "limit",
            pinged,
            pressure: "severe",
            availableBytes: 2 * GiB,
            processes: [
              DEFAULT_PROCESSES[0]!,
              {
                pid: 101,
                ppid: 100,
                startedAtMicros: 2_000_000,
                memoryBytes: 6 * GiB,
                args: ["node", "/tmp/node_modules/@playwright/mcp/cli.js"],
              },
            ],
          }),
        ),
      );
    }),
  );

  it.effect("does not signal a pid whose start time changed", () =>
    Effect.gen(function* () {
      const signaled: Array<string> = [];
      const notes: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
      yield* Effect.gen(function* () {
        const monitor = yield* MemoryMonitor.MemoryMonitor;
        const outcome = yield* monitor.stopRun({ threadId, runId: "101:2000000" });
        expect(outcome.stopped).toBe(false);
        expect(signaled).toEqual([]);
      }).pipe(
        Effect.provide(
          makeLayer(signaled, notes, {
            liveStartTimes: () => new Map([[101, 9_000_000]]),
          }),
        ),
      );
    }),
  );

  it.effect("does not escalate to SIGKILL once the pid's start time changed", () =>
    Effect.gen(function* () {
      const signaled: Array<string> = [];
      const notes: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
      let reused = false;
      yield* Effect.gen(function* () {
        const monitor = yield* MemoryMonitor.MemoryMonitor;
        const outcome = yield* monitor.stopRun({ threadId, runId: "101:2000000" });
        expect(outcome.stopped).toBe(true);
        expect(signaled).toEqual(["SIGTERM:101"]);
        reused = true;
        yield* TestClock.adjust("5 seconds");
        expect(signaled).toEqual(["SIGTERM:101"]);
      }).pipe(
        Effect.provide(
          makeLayer(signaled, notes, {
            liveStartTimes: () => new Map([[101, reused ? 9_000_000 : 2_000_000]]),
          }),
        ),
      );
    }),
  );
});
