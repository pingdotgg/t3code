import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { withRecordIdTable } from "./orchestrationV2IdTable.ts";
import { ResourceTelemetryHistory } from "./resourceTelemetry.ts";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TurnItem = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  runId: Schema.NullOr(Schema.String),
  nodeId: Schema.NullOr(Schema.String),
  providerThreadId: Schema.NullOr(Schema.String),
  providerTurnId: Schema.NullOr(Schema.String),
  nativeItemRef: Schema.NullOr(Schema.String),
  parentItemId: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  ordinal: Schema.Number,
  type: Schema.Literals(["reasoning", "assistant_message", "proposed_plan", "command_execution"]),
  status: Schema.Literals(["running", "completed", "failed"]),
  streaming: Schema.optionalKey(Schema.Boolean),
  updatedAt: Schema.DateTimeUtc,
  startedAt: Schema.DateTimeUtc,
  completedAt: Schema.NullOr(Schema.DateTimeUtc),
  legacyId: Schema.Number,
  relatedIds: Schema.Array(Schema.String),
});

const Snapshot = withRecordIdTable(
  Schema.Struct({
    projection: Schema.Struct({
      turnItems: Schema.Array(TurnItem),
      visibleTurnItems: Schema.Array(
        Schema.Struct({
          position: Schema.Number,
          sourceThreadId: Schema.String,
          sourceItemId: Schema.String,
          item: TurnItem,
        }),
      ),
    }),
    idTable: Schema.optionalKey(Schema.Literal(true)),
    compactItemFields: Schema.optionalKey(Schema.Literal(true)),
  }),
  () => "projection",
);

const encode = Schema.encodeSync(Schema.toCodecJson(Snapshot));
const decode = Schema.decodeUnknownSync(Schema.toCodecJson(Snapshot));

describe("withRecordIdTable + compactItemFields property round-trip", () => {
  it("round-trips 300 randomized turn-item snapshots losslessly across ID interning and delta field omission", () => {
    const rng = mulberry32(0x1d7ab1e);
    const threadIds = ["thread-a", "thread-b"] as const;
    const runIds = [null, "run-1", "run-2"] as const;
    const types = ["reasoning", "assistant_message", "proposed_plan", "command_execution"] as const;
    const statuses = ["running", "completed", "failed"] as const;

    for (let trial = 0; trial < 300; trial++) {
      const count = Math.floor(rng() * 8);
      let timeMs = 1_770_000_000_000;
      let ordinal = 0;
      const items: Array<typeof TurnItem.Type> = [];
      for (let i = 0; i < count; i++) {
        timeMs += rng() > 0.3 ? Math.floor(rng() * 5_000) : 0;
        ordinal += rng() > 0.25 ? 1 : 2;
        const updatedAt = DateTime.makeUnsafe(timeMs);
        const startedAt = rng() > 0.4 ? updatedAt : DateTime.makeUnsafe(timeMs - 100);
        const type = types[Math.floor(rng() * types.length)]!;
        const status = statuses[Math.floor(rng() * statuses.length)]!;
        items.push({
          id: `item-${trial}-${i}`,
          threadId: threadIds[Math.floor(rng() * threadIds.length)]!,
          runId: runIds[Math.floor(rng() * runIds.length)]!,
          nodeId: rng() > 0.5 ? "node-1" : null,
          providerThreadId: rng() > 0.5 ? "pt-1" : null,
          providerTurnId: rng() > 0.5 ? "pturn-1" : null,
          nativeItemRef: rng() > 0.7 ? `ref-${i}` : null,
          parentItemId: rng() > 0.7 ? `item-${trial}-0` : null,
          title: rng() > 0.6 ? `Title ${i}` : null,
          ordinal,
          type,
          status,
          ...(type !== "command_execution" ? { streaming: rng() > 0.7 } : {}),
          updatedAt,
          startedAt,
          completedAt: status === "completed" ? updatedAt : null,
          legacyId: Math.floor(rng() * 5),
          relatedIds: rng() > 0.5 ? [`item-${trial}-0`, threadIds[0]] : [],
        });
      }

      const payload = {
        projection: {
          turnItems: items,
          visibleTurnItems: items.map((item, idx) => ({
            position: idx,
            sourceThreadId: rng() > 0.2 ? item.threadId : threadIds[1],
            sourceItemId: rng() > 0.2 ? item.id : `item-${trial}-0`,
            item,
          })),
        },
      };

      const wireJson = JSON.parse(
        JSON.stringify(encode({ ...payload, idTable: true, compactItemFields: true })),
      );
      const decoded = decode(wireJson);
      expect(decoded).toEqual(payload);
    }
  });
});

const FullSnapshot = withRecordIdTable(
  Schema.Struct({
    projection: Schema.Struct({
      thread: Schema.Struct({ id: Schema.String }),
      runs: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          threadId: Schema.String,
          providerInstanceId: Schema.String,
          status: Schema.Literals(["running", "completed", "failed"]),
          requestedAt: Schema.DateTimeUtc,
          startedAt: Schema.NullOr(Schema.DateTimeUtc),
          completedAt: Schema.NullOr(Schema.DateTimeUtc),
        }),
      ),
      attempts: Schema.Array(Schema.String),
      nodes: Schema.Array(Schema.String),
      subagents: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          threadId: Schema.String,
          runId: Schema.NullOr(Schema.String),
          parentNodeId: Schema.String,
          origin: Schema.Literals(["provider_native", "app_owned"]),
          driver: Schema.String,
          providerInstanceId: Schema.String,
          childThreadId: Schema.NullOr(Schema.String),
          status: Schema.Literals(["running", "completed", "failed"]),
          prompt: Schema.String,
          result: Schema.NullOr(Schema.String),
          promptOmitted: Schema.optionalKey(Schema.Literal(true)),
          resultOmitted: Schema.optionalKey(Schema.Literal(true)),
          startedAt: Schema.NullOr(Schema.DateTimeUtc),
          completedAt: Schema.NullOr(Schema.DateTimeUtc),
          updatedAt: Schema.DateTimeUtc,
        }),
      ),
      providerSessions: Schema.Array(Schema.String),
      providerThreads: Schema.Array(Schema.String),
      providerTurns: Schema.Array(Schema.String),
      runtimeRequests: Schema.Array(Schema.String),
      messages: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          threadId: Schema.String,
          runId: Schema.NullOr(Schema.String),
          nodeId: Schema.NullOr(Schema.String),
          role: Schema.Literals(["user", "assistant", "system"]),
          text: Schema.String,
          attachments: Schema.Array(Schema.String),
          streaming: Schema.Boolean,
          createdAt: Schema.DateTimeUtc,
          updatedAt: Schema.DateTimeUtc,
        }),
      ),
      plans: Schema.Array(Schema.String),
      turnItems: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          threadId: Schema.String,
          runId: Schema.NullOr(Schema.String),
          nodeId: Schema.NullOr(Schema.String),
          providerThreadId: Schema.NullOr(Schema.String),
          providerTurnId: Schema.NullOr(Schema.String),
          nativeItemRef: Schema.NullOr(Schema.String),
          parentItemId: Schema.NullOr(Schema.String),
          title: Schema.NullOr(Schema.String),
          ordinal: Schema.Number,
          type: Schema.Literals(["assistant_message", "subagent", "checkpoint"]),
          status: Schema.Literals(["running", "completed", "failed"]),
          text: Schema.optionalKey(Schema.String),
          textOmitted: Schema.optionalKey(Schema.Literal(true)),
          prompt: Schema.optionalKey(Schema.String),
          promptOmitted: Schema.optionalKey(Schema.Literal(true)),
          result: Schema.optionalKey(Schema.NullOr(Schema.String)),
          resultOmitted: Schema.optionalKey(Schema.Literal(true)),
          files: Schema.optionalKey(Schema.Array(Schema.String)),
          filesOmitted: Schema.optionalKey(Schema.Literal(true)),
          childThreadId: Schema.optionalKey(Schema.NullOr(Schema.String)),
          origin: Schema.optionalKey(Schema.Literals(["provider_native", "app_owned"])),
          driver: Schema.optionalKey(Schema.String),
          providerInstanceId: Schema.optionalKey(Schema.String),
          updatedAt: Schema.DateTimeUtc,
          startedAt: Schema.DateTimeUtc,
          completedAt: Schema.NullOr(Schema.DateTimeUtc),
        }),
      ),
      checkpointScopes: Schema.Array(Schema.String),
      checkpoints: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          threadId: Schema.String,
          scopeId: Schema.String,
          runId: Schema.NullOr(Schema.String),
          nodeId: Schema.String,
          status: Schema.Literals(["ready", "missing", "error", "stale"]),
          files: Schema.Array(Schema.String),
          capturedAt: Schema.DateTimeUtc,
        }),
      ),
      contextHandoffs: Schema.Array(Schema.String),
      contextTransfers: Schema.Array(Schema.String),
      visibleTurnItems: Schema.Array(
        Schema.Struct({
          position: Schema.Number,
          sourceThreadId: Schema.String,
          sourceItemId: Schema.String,
          item: Schema.Struct({
            id: Schema.String,
            threadId: Schema.String,
            runId: Schema.NullOr(Schema.String),
            nodeId: Schema.NullOr(Schema.String),
            providerThreadId: Schema.NullOr(Schema.String),
            providerTurnId: Schema.NullOr(Schema.String),
            nativeItemRef: Schema.NullOr(Schema.String),
            parentItemId: Schema.NullOr(Schema.String),
            title: Schema.NullOr(Schema.String),
            ordinal: Schema.Number,
            type: Schema.Literals(["assistant_message", "subagent", "checkpoint"]),
            status: Schema.Literals(["running", "completed", "failed"]),
            text: Schema.optionalKey(Schema.String),
            textOmitted: Schema.optionalKey(Schema.Literal(true)),
            prompt: Schema.optionalKey(Schema.String),
            promptOmitted: Schema.optionalKey(Schema.Literal(true)),
            result: Schema.optionalKey(Schema.NullOr(Schema.String)),
            resultOmitted: Schema.optionalKey(Schema.Literal(true)),
            files: Schema.optionalKey(Schema.Array(Schema.String)),
            filesOmitted: Schema.optionalKey(Schema.Literal(true)),
            childThreadId: Schema.optionalKey(Schema.NullOr(Schema.String)),
            origin: Schema.optionalKey(Schema.Literals(["provider_native", "app_owned"])),
            driver: Schema.optionalKey(Schema.String),
            providerInstanceId: Schema.optionalKey(Schema.String),
            updatedAt: Schema.DateTimeUtc,
            startedAt: Schema.DateTimeUtc,
            completedAt: Schema.NullOr(Schema.DateTimeUtc),
          }),
        }),
      ),
    }),
    idTable: Schema.optionalKey(Schema.Literal(true)),
    compactItemFields: Schema.optionalKey(Schema.Literal(true)),
    compactRecords: Schema.optionalKey(Schema.Literal(true)),
  }),
  () => "projection",
);

const encodeFull = Schema.encodeSync(Schema.toCodecJson(FullSnapshot));
const decodeFull = Schema.decodeUnknownSync(Schema.toCodecJson(FullSnapshot));

describe("withRecordIdTable + compactItemFields + compactRecords property round-trip", () => {
  it("round-trips 300 randomized full projection snapshots losslessly", () => {
    const rng = mulberry32(0xc099ac7);
    const threadIds = ["thread-a", "thread-b"] as const;
    const runIds = [null, "run-1", "run-2"] as const;
    const drivers = ["codex", "claudeAgent"] as const;
    const origins = ["app_owned", "provider_native"] as const;
    const statuses = ["running", "completed", "failed"] as const;
    const cpStatuses = ["ready", "missing", "error", "stale"] as const;

    for (let trial = 0; trial < 300; trial++) {
      let timeMs = 1_770_000_000_000;
      const tick = () => {
        timeMs += rng() > 0.35 ? Math.floor(rng() * 4_000) : 0;
        return DateTime.makeUnsafe(timeMs);
      };
      const runs = Array.from({ length: Math.floor(rng() * 3) }, (_, i) => {
        const requestedAt = tick();
        const status = statuses[Math.floor(rng() * statuses.length)]!;
        return {
          id: `run-${i}`,
          threadId: threadIds[Math.floor(rng() * threadIds.length)]!,
          providerInstanceId: drivers[Math.floor(rng() * drivers.length)]!,
          status,
          requestedAt,
          startedAt: rng() > 0.3 ? requestedAt : null,
          completedAt: status === "completed" ? requestedAt : null,
        };
      });
      const subagents = Array.from({ length: Math.floor(rng() * 4) }, (_, i) => {
        const updatedAt = tick();
        const promptOmitted = rng() > 0.5;
        const resultOmitted = rng() > 0.5;
        const status = statuses[Math.floor(rng() * statuses.length)]!;
        return {
          id: `sub-${i}`,
          threadId: threadIds[Math.floor(rng() * threadIds.length)]!,
          runId: runIds[Math.floor(rng() * runIds.length)]!,
          parentNodeId: rng() > 0.5 ? "node-root" : `node-${i}`,
          origin: origins[Math.floor(rng() * origins.length)]!,
          driver: drivers[Math.floor(rng() * drivers.length)]!,
          providerInstanceId: drivers[Math.floor(rng() * drivers.length)]!,
          childThreadId: rng() > 0.7 ? "child-1" : null,
          status,
          prompt: promptOmitted ? "" : `prompt-${i}`,
          result: resultOmitted ? null : `result-${i}`,
          ...(promptOmitted ? { promptOmitted: true as const } : {}),
          ...(resultOmitted ? { resultOmitted: true as const } : {}),
          startedAt: rng() > 0.4 ? updatedAt : null,
          completedAt: status === "completed" ? updatedAt : null,
          updatedAt,
        };
      });
      const messages = Array.from({ length: Math.floor(rng() * 4) }, (_, i) => {
        const updatedAt = tick();
        return {
          id: `msg-${i}`,
          threadId: threadIds[Math.floor(rng() * threadIds.length)]!,
          runId: runIds[Math.floor(rng() * runIds.length)]!,
          nodeId: rng() > 0.5 ? "node-1" : null,
          role: (["user", "assistant", "system"] as const)[Math.floor(rng() * 3)]!,
          text: `hello-${i}`,
          attachments: rng() > 0.7 ? [`att-${i}`] : [],
          streaming: rng() > 0.7,
          createdAt: rng() > 0.4 ? updatedAt : DateTime.makeUnsafe(timeMs - 500),
          updatedAt,
        };
      });
      const checkpoints = Array.from({ length: Math.floor(rng() * 3) }, (_, i) => ({
        id: `cp-${i}`,
        threadId: threadIds[Math.floor(rng() * threadIds.length)]!,
        scopeId: rng() > 0.5 ? "scope-1" : "scope-2",
        runId: runIds[Math.floor(rng() * runIds.length)]!,
        nodeId: rng() > 0.5 ? "node-1" : "node-2",
        status: cpStatuses[Math.floor(rng() * cpStatuses.length)]!,
        files: rng() > 0.7 ? [`f-${i}.ts`] : [],
        capturedAt: tick(),
      }));
      const turnItems = Array.from({ length: Math.floor(rng() * 6) }, (_, i) => {
        const updatedAt = tick();
        const type = (["assistant_message", "subagent", "checkpoint"] as const)[
          Math.floor(rng() * 3)
        ]!;
        const status = statuses[Math.floor(rng() * statuses.length)]!;
        const base = {
          id: `ti-${i}`,
          threadId: threadIds[Math.floor(rng() * threadIds.length)]!,
          runId: runIds[Math.floor(rng() * runIds.length)]!,
          nodeId: rng() > 0.5 ? "node-1" : null,
          providerThreadId: rng() > 0.5 ? "pt-1" : null,
          providerTurnId: rng() > 0.5 ? "pturn-1" : null,
          nativeItemRef: null,
          parentItemId: null,
          title: null,
          ordinal: i,
          type,
          status,
          updatedAt,
          startedAt: rng() > 0.4 ? updatedAt : DateTime.makeUnsafe(timeMs - 10),
          completedAt: status === "completed" ? updatedAt : null,
        };
        if (type === "assistant_message") {
          const textOmitted = rng() > 0.5;
          return {
            ...base,
            text: textOmitted ? "" : `msg-${i}`,
            ...(textOmitted ? { textOmitted: true as const } : {}),
          };
        }
        if (type === "subagent") {
          const promptOmitted = rng() > 0.5;
          const resultOmitted = rng() > 0.5;
          return {
            ...base,
            prompt: promptOmitted ? "" : `p-${i}`,
            result: resultOmitted ? null : `r-${i}`,
            ...(promptOmitted ? { promptOmitted: true as const } : {}),
            ...(resultOmitted ? { resultOmitted: true as const } : {}),
            childThreadId: rng() > 0.7 ? "child-2" : null,
            origin: origins[Math.floor(rng() * origins.length)]!,
            driver: drivers[Math.floor(rng() * drivers.length)]!,
            providerInstanceId: drivers[Math.floor(rng() * drivers.length)]!,
          };
        }
        const filesOmitted = rng() > 0.5;
        return {
          ...base,
          files: filesOmitted ? [] : [`file-${i}.ts`],
          ...(filesOmitted ? { filesOmitted: true as const } : {}),
        };
      });
      const payload = {
        projection: {
          thread: { id: "thread-a" },
          runs,
          attempts: [],
          nodes: [],
          subagents,
          providerSessions: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          messages,
          plans: [],
          turnItems,
          checkpointScopes: [],
          checkpoints,
          contextHandoffs: [],
          contextTransfers: [],
          visibleTurnItems: turnItems.map((item, position) => ({
            position,
            sourceThreadId: item.threadId,
            sourceItemId: item.id,
            item,
          })),
        },
      };
      const wireJson = JSON.parse(
        JSON.stringify(
          encodeFull({
            ...payload,
            idTable: true,
            compactItemFields: true,
            compactRecords: true,
          }),
        ),
      );
      expect(decodeFull(wireJson)).toEqual(payload);
    }
  });
});

describe("ResourceTelemetryHistory compactBuckets round-trip", () => {
  it("losslessly encodes and decodes columnar delta-timestamp buckets", () => {
    const encodeHistory = Schema.encodeSync(Schema.toCodecJson(ResourceTelemetryHistory));
    const decodeHistory = Schema.decodeUnknownSync(Schema.toCodecJson(ResourceTelemetryHistory));
    const baseMs = 1_770_000_000_000;
    const history: ResourceTelemetryHistory = {
      readAt: DateTime.makeUnsafe(baseMs + 30_000),
      windowMs: 300_000,
      bucketMs: 5_000,
      sampleIntervalMs: 1_000,
      retainedSampleCount: 6,
      buckets: Array.from({ length: 6 }, (_, i) => ({
        startedAt: DateTime.makeUnsafe(baseMs + i * 5_000),
        endedAt: DateTime.makeUnsafe(baseMs + (i + 1) * 5_000),
        avgCpuPercent: 12.5 + i,
        maxCpuPercent: 25 + i * 2,
        maxRssBytes: 100_000_000 + i * 1_024,
        ioReadBytes: i * 512,
        ioWriteBytes: i * 256,
        maxProcessCount: 3 + (i % 2),
      })),
      topProcesses: [
        {
          identity: { pid: 1001, startTimeMs: 1_770_000_000_000 },
          ppid: 1,
          depth: 0,
          name: "node",
          command: "node apps/server/src/bin.ts",
          category: "server",
          firstSeenAt: DateTime.makeUnsafe(baseMs),
          lastSeenAt: DateTime.makeUnsafe(baseMs + 30_000),
          currentCpuPercent: 14.2,
          avgCpuPercent: 11.5,
          maxCpuPercent: 28.0,
          cpuTimeMs: 3_450,
          currentRssBytes: 120_000_000,
          peakRssBytes: 140_000_000,
          ioReadBytes: 4_096,
          ioWriteBytes: 2_048,
          ioSemantics: "logical",
          sampleCount: 6,
        },
        {
          identity: { pid: 1002, startTimeMs: 1_770_000_001_000 },
          ppid: 1001,
          depth: 1,
          name: "resource-monitor",
          command: "resource-monitor",
          category: "resource-monitor",
          firstSeenAt: DateTime.makeUnsafe(baseMs + 5_000),
          lastSeenAt: DateTime.makeUnsafe(baseMs + 25_000),
          currentCpuPercent: 0.4,
          avgCpuPercent: 0.3,
          maxCpuPercent: 0.8,
          cpuTimeMs: 90,
          currentRssBytes: 12_000_000,
          peakRssBytes: 13_000_000,
          ioReadBytes: 0,
          ioWriteBytes: 0,
          ioSemantics: "unavailable",
          sampleCount: 5,
        },
      ],
      health: {
        native: { status: "healthy", lastSampleAt: Option.none(), lastError: Option.none() },
        desktop: { status: "unavailable", lastSampleAt: Option.none(), lastError: Option.none() },
        sidecarVersion: Option.none(),
        sidecarPid: Option.none(),
        restartCount: 0,
        collectionDurationMicros: 120,
        scannedProcessCount: 10,
        retainedProcessCount: 6,
        inaccessibleProcessCount: 0,
      },
    };
    const wireJson = JSON.parse(
      JSON.stringify(encodeHistory({ ...history, compactBuckets: true })),
    ) as Record<string, unknown>;
    expect(wireJson.bucketColumns).toBeDefined();
    expect(wireJson.buckets).toBeUndefined();
    expect(wireJson.processColumns).toBeDefined();
    expect(wireJson.topProcesses).toBeUndefined();
    expect(decodeHistory(wireJson)).toEqual(history);
  });
});

describe("withRecordIdTable compact text-delta tuple round-trip", () => {
  const StreamItem = withRecordIdTable(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("text-delta"),
        sequence: Schema.Number,
        target: Schema.Literal("message"),
        id: Schema.String,
        mirrorItemId: Schema.optionalKey(Schema.String),
        offset: Schema.Number,
        chunk: Schema.String,
        occurredAt: Schema.DateTimeUtc,
        updatedAt: Schema.optionalKey(Schema.DateTimeUtc),
        mirrorUpdatedAt: Schema.optionalKey(Schema.DateTimeUtc),
        done: Schema.optionalKey(Schema.Literal(true)),
        compactDelta: Schema.optionalKey(Schema.Literal(true)),
      }),
      Schema.Struct({
        kind: Schema.Literal("text-delta"),
        sequence: Schema.Number,
        target: Schema.Literal("turn-item"),
        id: Schema.String,
        offset: Schema.Number,
        chunk: Schema.String,
        occurredAt: Schema.DateTimeUtc,
        updatedAt: Schema.optionalKey(Schema.DateTimeUtc),
        done: Schema.optionalKey(Schema.Literal(true)),
        compactDelta: Schema.optionalKey(Schema.Literal(true)),
      }),
      Schema.Struct({
        kind: Schema.Literal("text-delta"),
        sequence: Schema.Number,
        target: Schema.Literal("plan"),
        id: Schema.String,
        mirrorItemId: Schema.optionalKey(Schema.String),
        offset: Schema.Number,
        chunk: Schema.String,
        occurredAt: Schema.DateTimeUtc,
        mirrorUpdatedAt: Schema.optionalKey(Schema.DateTimeUtc),
        compactDelta: Schema.optionalKey(Schema.Literal(true)),
      }),
    ]),
    () => undefined,
  );
  const enc = Schema.encodeSync(Schema.toCodecJson(StreamItem));
  const dec = Schema.decodeUnknownSync(Schema.toCodecJson(StreamItem));

  it("round-trips all 3 targets and optional flag combinations losslessly", () => {
    const t0 = DateTime.makeUnsafe(1_770_000_000_000);
    const t1 = DateTime.makeUnsafe(1_770_000_000_250);
    const t2 = DateTime.makeUnsafe(1_770_000_000_400);
    const cases: Array<typeof StreamItem.Type> = [
      {
        kind: "text-delta",
        sequence: 1,
        target: "turn-item",
        id: "ti-1",
        offset: 0,
        chunk: "hi",
        occurredAt: t0,
      },
      {
        kind: "text-delta",
        sequence: 2,
        target: "turn-item",
        id: "ti-1",
        offset: 2,
        chunk: "!",
        occurredAt: t0,
        updatedAt: t1,
        done: true,
      },
      {
        kind: "text-delta",
        sequence: 3,
        target: "message",
        id: "m-1",
        offset: 10,
        chunk: "a",
        occurredAt: t0,
        mirrorItemId: "mi-1",
        updatedAt: t1,
        mirrorUpdatedAt: t2,
        done: true,
      },
      {
        kind: "text-delta",
        sequence: 4,
        target: "message",
        id: "m-1",
        offset: 11,
        chunk: "b",
        occurredAt: t0,
        mirrorItemId: "mi-1",
      },
      {
        kind: "text-delta",
        sequence: 5,
        target: "plan",
        id: "p-1",
        offset: 0,
        chunk: "# Plan",
        occurredAt: t0,
        mirrorItemId: "pm-1",
        mirrorUpdatedAt: t1,
      },
    ];
    for (const item of cases) {
      const wire = JSON.parse(JSON.stringify(enc({ ...item, compactDelta: true }))) as Record<
        string,
        unknown
      >;
      expect(Array.isArray(wire.d)).toBe(true);
      expect(dec(wire)).toEqual(item);
    }
  });
});

describe("withRecordIdTable compactRecords nativeItemRef elision", () => {
  const ProviderRef = Schema.Struct({
    driver: Schema.String,
    nativeId: Schema.NullOr(Schema.String),
    strength: Schema.Literals(["strong", "weak"]),
    fingerprint: Schema.optional(Schema.String),
    ordinal: Schema.optional(Schema.Number),
  });
  const Item = Schema.Struct({
    id: Schema.String,
    threadId: Schema.String,
    type: Schema.Literal("reasoning"),
    nativeItemRef: Schema.NullOr(ProviderRef),
  });
  const Container = withRecordIdTable(
    Schema.Struct({
      projection: Schema.Struct({ turnItems: Schema.Array(Item) }),
      idTable: Schema.optionalKey(Schema.Literal(true)),
      compactItemFields: Schema.optionalKey(Schema.Literal(true)),
      compactRecords: Schema.optionalKey(Schema.Literal(true)),
    }),
    () => "projection",
  );
  const enc = Schema.encodeSync(Schema.toCodecJson(Container));
  const dec = Schema.decodeUnknownSync(Schema.toCodecJson(Container));

  it("round-trips canonical, encoded, non-canonical, weak, extra-field, and null nativeItemRef values with and without idTable", () => {
    const sample: typeof Container.Type = {
      projection: {
        turnItems: [
          {
            id: "turn-item:provider:claudeAgent:native-item:item_1",
            threadId: "t-1",
            type: "reasoning",
            nativeItemRef: { driver: "claudeAgent", nativeId: "item_1", strength: "strong" },
          },
          {
            id: "turn-item:provider:claudeAgent:native-item:a%3Ab%2Fc%20d",
            threadId: "t-1",
            type: "reasoning",
            nativeItemRef: { driver: "claudeAgent", nativeId: "a:b/c d", strength: "strong" },
          },
          {
            id: "turn-item:provider:claudeAgent:native-item:weak_1",
            threadId: "t-1",
            type: "reasoning",
            nativeItemRef: { driver: "claudeAgent", nativeId: "weak_1", strength: "weak" },
          },
          {
            id: "turn-item:provider:claudeAgent:native-item:fp_1",
            threadId: "t-1",
            type: "reasoning",
            nativeItemRef: {
              driver: "claudeAgent",
              nativeId: "fp_1",
              strength: "strong",
              fingerprint: "abc",
            },
          },
          {
            id: "turn-item:provider:claudeAgent:native-item:ord_1",
            threadId: "t-1",
            type: "reasoning",
            nativeItemRef: {
              driver: "claudeAgent",
              nativeId: "ord_1",
              strength: "strong",
              ordinal: 3,
            },
          },
          {
            id: "custom-id-1",
            threadId: "t-1",
            type: "reasoning",
            nativeItemRef: { driver: "claudeAgent", nativeId: "other", strength: "strong" },
          },
          {
            id: "turn-item:provider:claudeAgent:native-item:null_1",
            threadId: "t-1",
            type: "reasoning",
            nativeItemRef: null,
          },
        ],
      },
    };
    for (const idTable of [false, true] as const) {
      const wireRaw = JSON.stringify(
        enc({
          ...sample,
          compactItemFields: true,
          compactRecords: true,
          ...(idTable ? { idTable: true } : {}),
        }),
      );
      const wire = JSON.parse(wireRaw) as {
        projection: { turnItems: Array<Record<string, unknown>> };
      };
      expect(wire.projection.turnItems[0]!.n).toBe(1);
      expect(wire.projection.turnItems[0]!.nativeItemRef).toBeUndefined();
      expect(wire.projection.turnItems[1]!.n).toBe(2);
      expect(wire.projection.turnItems[1]!.nativeItemRef).toBeUndefined();
      expect(wire.projection.turnItems[2]!.n).toBeUndefined();
      expect(wire.projection.turnItems[3]!.n).toBeUndefined();
      expect(wire.projection.turnItems[4]!.n).toBeUndefined();
      expect(wire.projection.turnItems[5]!.n).toBeUndefined();
      expect(wire.projection.turnItems[6]!.nativeItemRef).toBeUndefined();
      expect(wire.projection.turnItems[6]!.n).toBeUndefined();
      const plainRaw = JSON.stringify(enc(sample));
      expect(wireRaw.length).toBeLessThan(plainRaw.length);
      expect(dec(wire)).toEqual(sample);
    }
  });

  it("keeps lone surrogate nativeId intact without throwing during compact encoding (L2)", () => {
    const lone = "bad\uD800id";
    const sample = {
      projection: {
        turnItems: [
          {
            id: `turn-item:provider:claudeAgent:native-item:${lone}`,
            threadId: "t-1",
            type: "reasoning" as const,
            nativeItemRef: {
              driver: "claudeAgent",
              nativeId: lone,
              strength: "strong" as const,
            },
          },
        ],
      },
    };
    const wire = JSON.parse(
      JSON.stringify(enc({ ...sample, compactItemFields: true, compactRecords: true })),
    ) as { projection: { turnItems: Array<Record<string, unknown>> } };
    expect(wire.projection.turnItems[0]!.n).toBe(1);
    expect(dec(wire)).toEqual(sample);

    const mismatched = {
      projection: {
        turnItems: [
          {
            id: "turn-item:provider:claudeAgent:native-item:other",
            threadId: "t-1",
            type: "reasoning" as const,
            nativeItemRef: {
              driver: "claudeAgent",
              nativeId: lone,
              strength: "strong" as const,
            },
          },
        ],
      },
    };
    const wire2 = JSON.parse(
      JSON.stringify(enc({ ...mismatched, compactItemFields: true, compactRecords: true })),
    ) as { projection: { turnItems: Array<Record<string, unknown>> } };
    expect(wire2.projection.turnItems[0]!.n).toBeUndefined();
    expect(dec(wire2)).toEqual(mismatched);
  });
});
