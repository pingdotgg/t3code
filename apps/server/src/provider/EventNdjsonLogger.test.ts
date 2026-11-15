// oxlint-disable effecttsgo/node-builtin-import -- reads, truncates and lists the log files the logger wrote, synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ThreadId } from "@t2code/contracts/baseSchemas";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { RotatingFileSinkError } from "@t2code/shared/logging";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  makeEventNdjsonLogStore,
  type PendingRecord,
  writeBatchedMessages,
} from "./EventNdjsonLogger.ts";

const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const decodeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number })),
);
const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function ownedLogPath(basePath: string, segment: string): string {
  const basename = NodePath.basename(basePath);
  const extension = NodePath.extname(basename);
  const stem = extension.length > 0 ? basename.slice(0, -extension.length) : basename;
  return NodePath.join(NodePath.dirname(basePath), `${stem}.${segment}.log`);
}

function parseLogLine(line: string) {
  const match = /^\[([^\]]+)\] ([A-Z]+): (.+)$/.exec(line);
  assert.notEqual(match, null);
  if (!match) {
    throw new Error(`invalid log line: ${line}`);
  }
  const observedAt = match[1];
  const stream = match[2];
  const payload = match[3];
  if (!observedAt || !stream || payload === undefined) {
    throw new Error(`invalid log line: ${line}`);
  }
  return {
    observedAt,
    stream,
    payload,
  };
}

it.layer(NodeServices.layer)("EventNdjsonLogger", (it) => {
  it.effect("summarizes circular events without exposing their contents in diagnostics", () => {
    const messages: Array<unknown> = [];
    const logCapture = Logger.make<unknown, void>(({ message }) => {
      if (Array.isArray(message)) {
        messages.push(...message);
      } else {
        messages.push(message);
      }
    });
    const secret = "secret-circular-event-value";

    return Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "provider-native.ndjson");
      const circular: Record<string, unknown> = { secret };
      circular.self = circular;

      try {
        const store = yield* makeEventNdjsonLogStore(basePath);
        const logger = store.logger("native");
        yield* logger.write(circular, ThreadId.make("thread-1"));
        yield* store.close();

        const serialized = encodeUnknownJson(messages);
        assert.notInclude(serialized, secret);
        const line = parseLogLine(
          NodeFS.readFileSync(ownedLogPath(basePath, "thread-1"), "utf8").trim(),
        );
        assert.equal(line.payload, '{"truncated":true}');
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(Logger.layer([logCapture], { mergeWithExisting: false })));
  });

  it.effect(
    "falls back to a global segment when orchestration thread id is missing or invalid",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
        const basePath = NodePath.join(tempDir, "provider-canonical.ndjson");

        try {
          const store = yield* makeEventNdjsonLogStore(basePath);
          const logger = store.logger("orchestration");

          yield* logger.write({ id: "evt-no-thread" }, null);
          yield* logger.write({ id: "evt-invalid-thread" }, "!!!" as unknown as ThreadId);
          yield* store.close();

          const globalPath = ownedLogPath(basePath, "_global");
          assert.equal(NodeFS.existsSync(globalPath), true);
          const lines = NodeFS.readFileSync(globalPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => parseLogLine(line));
          assert.equal(lines.length, 2);
          assert.equal(Number.isNaN(Date.parse(lines[0]?.observedAt ?? "")), false);
          assert.equal(Number.isNaN(Date.parse(lines[1]?.observedAt ?? "")), false);
          assert.equal(lines[0]?.stream, "ORCH");
          assert.equal(lines[0]?.payload, '{"id":"evt-no-thread"}');
          assert.equal(lines[1]?.stream, "ORCH");
          assert.equal(lines[1]?.payload, '{"id":"evt-invalid-thread"}');
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("shares one thread writer across native and canonical streams", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const native = store.logger("native");
        const canonical = store.logger("canonical");
        const threadId = ThreadId.make("thread-shared");

        yield* native.write({ id: "native-event" }, threadId);
        yield* canonical.write({ type: "item.completed", id: "canonical-event" }, threadId);
        yield* store.close();

        const lines = NodeFS.readFileSync(ownedLogPath(basePath, "thread-shared"), "utf8")
          .trim()
          .split("\n")
          .map(parseLogLine);

        assert.deepEqual(
          lines.map(({ stream, payload }) => ({ stream, payload })),
          [
            { stream: "NTIVE", payload: '{"id":"native-event"}' },
            {
              stream: "CANON",
              payload: '{"type":"item.completed","id":"canonical-event"}',
            },
          ],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps long thread ids that share a prefix in separate files", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const prefix =
        "thread:delegated-task:command%3Amcp%3A00000000-0000-4000-8000-000000000000%3Adelegate-task%3A";

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const logger = store.logger("native");
        yield* logger.write({ id: "first" }, ThreadId.make(`${prefix}review-the-diff`));
        yield* logger.write({ id: "second" }, ThreadId.make(`${prefix}write-the-tests`));
        yield* store.close();

        const files = NodeFS.readdirSync(tempDir);
        assert.equal(files.length, 2);
        assert.deepEqual(
          files
            .map((name) =>
              NodeFS.readFileSync(NodePath.join(tempDir, name), "utf8")
                .trim()
                .split("\n")
                .map((line) => parseLogLine(line).payload),
            )
            .toSorted(),
          [['{"id":"first"}'], ['{"id":"second"}']],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps shared store views non-owning when one adapter closes", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const native = store.logger("native");
        const canonical = store.logger("canonical");
        const threadId = ThreadId.make("thread-shared-close");

        yield* native.write({ id: "before-close" }, threadId);
        yield* native.close();
        yield* canonical.write({ type: "item.completed", id: "after-close" }, threadId);
        yield* store.close();

        const lines = NodeFS.readFileSync(ownedLogPath(basePath, "thread-shared-close"), "utf8")
          .trim()
          .split("\n")
          .map(parseLogLine);

        assert.deepEqual(
          lines.map(({ stream, payload }) => ({ stream, payload })),
          [
            { stream: "NTIVE", payload: '{"id":"before-close"}' },
            {
              stream: "CANON",
              payload: '{"type":"item.completed","id":"after-close"}',
            },
          ],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps accepting a bounded burst in order while a threshold append is stalled", () => {
    const warnings: Array<unknown> = [];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const basePath = NodePath.join(yield* fs.makeTempDirectoryScoped(), "events.log");
      const entered = yield* Latch.make();
      const resume = yield* Latch.make();
      const store = yield* makeEventNdjsonLogStore(basePath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (path, data, options) =>
            entered.open.pipe(
              Effect.andThen(resume.await),
              Effect.andThen(fs.writeFile(path, data, options)),
            ),
        }),
      );
      yield* Effect.addFinalizer(() => resume.open.pipe(Effect.andThen(store.close())));
      const native = store.logger("native");
      const canonical = store.logger("canonical");
      const thread = ThreadId.make("shared");
      const other = ThreadId.make("other");
      const body = "x".repeat(32 * 1024);
      const fork = Effect.forkChild({ startImmediately: true });

      // The first 32 records trigger the 1 MiB flush. Small records then fill the waiting batch.
      for (let id = 0; id < 31; id++) yield* native.write({ id, body }, thread);
      const trigger = yield* native.write({ id: 31, body }, thread).pipe(fork);
      yield* entered.await;
      const concurrent = yield* canonical.write({ id: 0 }, other).pipe(fork);
      assert.isDefined(concurrent.pollUnsafe(), "another thread waited for the blocked append");
      assert.isDefined(trigger.pollUnsafe(), "the threshold write waited for its own append");

      const expectedIds = Array.from({ length: 32 + 1024 - 1 }, (_, id) => id);
      for (let id = 32; id < expectedIds.length + 8; id++) yield* canonical.write({ id }, thread);
      const closing = yield* store.close().pipe(fork);
      assert.isUndefined(closing.pollUnsafe());
      yield* native.write({ id: "after-close" }, thread);
      yield* resume.open;
      yield* Fiber.join(closing);

      const ids = (segment: ThreadId) =>
        NodeFS.readFileSync(ownedLogPath(basePath, segment), "utf8")
          .trim()
          .split("\n")
          .map((line) => decodeRecord(parseLogLine(line).payload).id);
      assert.deepEqual(warnings, [["provider event log buffer full", { droppedRecords: 8 }]]);
      assert.deepEqual(ids(other), [0]);
      assert.deepEqual(ids(thread), expectedIds);
    }).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => warnings.push(message))])));
  });

  it.effect("flushes a small batch on the default timer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const basePath = NodePath.join(yield* fs.makeTempDirectoryScoped(), "events.log");
      const appended = yield* Latch.make();
      const store = yield* makeEventNdjsonLogStore(basePath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (path, data, options) =>
            fs.writeFile(path, data, options).pipe(Effect.tap(() => appended.open)),
        }),
      );
      yield* Effect.addFinalizer(() => store.close());
      yield* store.logger("native").write({ id: 1 }, ThreadId.make("timer"));
      yield* TestClock.adjust("1 second");
      yield* appended.await;
      const contents = yield* fs.readFileString(ownedLogPath(basePath, "timer"));
      assert.equal(parseLogLine(contents.trim()).payload, '{"id":1}');
    }),
  );

  it.effect("does not strand a later batch after an interrupted write", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const threadPath = ownedLogPath(basePath, "thread-interrupted");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 1_000 });
        const logger = store.logger("native");
        const interruptedWrite = yield* logger
          .write({ id: "possibly-interrupted" }, ThreadId.make("thread-interrupted"))
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(interruptedWrite);
        yield* logger.write({ id: "accepted" }, ThreadId.make("thread-interrupted"));

        yield* TestClock.adjust(1_000);
        yield* store.close();

        assert.equal(NodeFS.existsSync(threadPath), true);
        assert.include(NodeFS.readFileSync(threadPath, "utf8"), '{"id":"accepted"}');
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("drops transient provider events before serialization", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const canonical = store.logger("canonical");
        const native = store.logger("native");
        const threadId = ThreadId.make("thread-filtered");
        const circularDelta: Record<string, unknown> = { type: "content.delta" };
        circularDelta["self"] = circularDelta;

        yield* canonical.write(circularDelta, threadId);
        yield* canonical.write({ type: "item.completed", id: "final" }, threadId);
        yield* native.write({ type: "content.delta", id: "native-delta" }, threadId);
        yield* native.write(
          { method: "item/agentMessage/delta", payload: circularDelta },
          threadId,
        );
        yield* native.write(
          { method: "thread/realtime/outputAudio/delta", payload: circularDelta },
          threadId,
        );
        yield* native.write(
          { method: "thread/realtime/transcript/delta", payload: circularDelta },
          threadId,
        );
        yield* native.write({ method: "turn/diff/updated", payload: circularDelta }, threadId);
        yield* native.write(
          {
            event: {
              direction: "incoming",
              stage: "decoded",
              payload: {
                method: "turn/diff/updated",
                get params() {
                  throw new Error("unused diff snapshots must not be traversed");
                },
              },
            },
          },
          threadId,
        );
        yield* native.write(
          {
            event: {
              method: "claude/stream_event/content_block_delta/text_delta",
              payload: circularDelta,
            },
          },
          threadId,
        );
        yield* native.write(
          {
            event: {
              method: "session/update",
              payload: { update: { sessionUpdate: "agent_message_chunk" } },
            },
          },
          threadId,
        );
        yield* native.write(
          {
            event: {
              direction: "incoming",
              stage: "decoded",
              payload: { method: "item/commandExecution/outputDelta", params: circularDelta },
            },
          },
          threadId,
        );
        yield* native.write(
          {
            event: {
              direction: "incoming",
              stage: "decoded",
              payload: {
                type: "stream_event",
                event: { type: "content_block_delta", delta: circularDelta },
              },
            },
          },
          threadId,
        );
        yield* native.write(
          {
            event: {
              direction: "incoming",
              stage: "raw",
              get payload() {
                throw new Error("raw frames must not be inspected");
              },
            },
          },
          threadId,
        );
        yield* native.write(
          {
            event: {
              type: "message.part.updated",
              payload: { properties: { part: { type: "text" } } },
            },
          },
          threadId,
        );
        yield* native.write(
          {
            event: {
              type: "message.part.updated",
              payload: {
                properties: {
                  part: { type: "tool", state: { status: "running", output: "progress" } },
                },
              },
            },
          },
          threadId,
        );
        yield* native.write({ type: "turn.completed", id: "native-final" }, threadId);
        yield* store.close();

        const lines = NodeFS.readFileSync(ownedLogPath(basePath, "thread-filtered"), "utf8")
          .trim()
          .split("\n")
          .map(parseLogLine);

        assert.deepEqual(
          lines.map(({ stream, payload }) => ({ stream, payload })),
          [
            { stream: "CANON", payload: '{"type":"item.completed","id":"final"}' },
            { stream: "NTIVE", payload: '{"type":"turn.completed","id":"native-final"}' },
          ],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "drops Claude thinking-token counters while keeping system and terminal usage records",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
        const basePath = NodePath.join(tempDir, "events.log");
        const threadId = ThreadId.make("claude-thinking-tokens");
        const counter = {
          direction: "incoming",
          stage: "decoded",
          payload: {
            type: "system",
            subtype: "thinking_tokens",
            estimated_tokens: 50,
            estimated_tokens_delta: 50,
          },
        };
        const retained = [
          { type: "system", subtype: "init", session_id: "claude-session" },
          {
            type: "stream_event",
            event: { type: "message_delta", usage: { output_tokens: 10 } },
          },
          {
            type: "result",
            subtype: "success",
            usage: { output_tokens: 10, output_tokens_details: { thinking_tokens: 5 } },
          },
        ].map((payload) => ({ event: { direction: "incoming", stage: "decoded", payload } }));

        try {
          const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
          const native = store.logger("native");
          yield* native.write(counter, threadId);
          yield* native.write({ provider: "claudeAgent", event: counter }, threadId);
          for (const event of retained) {
            yield* native.write(event, threadId);
          }
          yield* store.close();

          const records = NodeFS.readFileSync(
            ownedLogPath(basePath, "claude-thinking-tokens"),
            "utf8",
          )
            .trim()
            .split("\n")
            .map((line) => decodeUnknownJson(parseLogLine(line).payload));
          assert.deepEqual(records, retained);
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("summarizes large histories without reading their items", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const turns = Array.from({ length: 10_000 });
      Object.defineProperty(turns, 0, {
        get: () => {
          throw new Error("history must not be serialized");
        },
      });

      try {
        const store = yield* makeEventNdjsonLogStore(basePath);
        yield* store.logger("native").write(
          {
            provider: "codex",
            event: {
              direction: "incoming",
              stage: "decoded",
              payload: { id: 42, result: { thread: { id: "native-thread", turns } } },
            },
          },
          ThreadId.make("large-history"),
        );
        yield* store.close();

        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-history"), "utf8");
        assert.isBelow(Buffer.byteLength(contents), 2_048);
        const record = decodeUnknownJson(parseLogLine(contents.trim()).payload);
        assert.nestedPropertyVal(record, "event.payload.id", 42);
        assert.nestedPropertyVal(record, "event.payload.result.thread.id", "native-thread");
        assert.nestedPropertyVal(record, "event.payload.result.thread.turns.itemCount", 10_000);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("drops Cursor streaming deltas while keeping its lifecycle updates", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const threadId = ThreadId.make("cursor-deltas");
      const cursorUpdate = (update: object) => ({
        provider: "cursor",
        kind: "protocol",
        event: {
          direction: "incoming",
          stage: "decoded",
          payload: { type: "interaction.update", runId: "run-1", update },
        },
      });
      const toolCall = { type: "shell", args: { command: "ls" } };
      const transient = [
        { type: "text-delta", text: "Hel" },
        { type: "thinking-delta", text: "Hmm" },
        { type: "token-delta", tokens: 3 },
        { type: "shell-output-delta", event: { stdout: "a.ts\n" } },
        { type: "partial-tool-call", callId: "call-1", modelCallId: "m-1", toolCall },
        {
          type: "tool-call-delta",
          callId: "call-1",
          modelCallId: "m-1",
          taskUpdate: { type: "text-delta", text: "Sub" },
        },
      ].map(cursorUpdate);
      const retained = [
        { type: "tool-call-started", callId: "call-1", modelCallId: "m-1", toolCall },
        {
          type: "tool-call-delta",
          callId: "call-1",
          modelCallId: "m-1",
          taskUpdate: { type: "tool-call-completed", callId: "call-2", toolCall },
        },
        { type: "tool-call-completed", callId: "call-1", modelCallId: "m-1", toolCall },
        { type: "turn-ended" },
      ].map(cursorUpdate);

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const native = store.logger("native");
        for (const event of [...transient, ...retained]) {
          yield* native.write(event, threadId);
        }
        yield* store.close();

        const records = NodeFS.readFileSync(ownedLogPath(basePath, "cursor-deltas"), "utf8")
          .trim()
          .split("\n")
          .map((line) => decodeUnknownJson(parseLogLine(line).payload));
        assert.deepEqual(records, retained);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("bounds oversized records while retaining failure details", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath);
        const logger = store.logger("native");
        const threadId = ThreadId.make("large-error");
        const failure = {
          method: "error",
          params: {
            threadId: "native-thread",
            turnId: "native-turn",
            error: { message: "The provider is unavailable.", code: "overloaded" },
            output: "x".repeat(128 * 1_024),
          },
        };
        yield* logger.write(failure, threadId);
        yield* logger.write({ id: "escaped", output: "\u0000".repeat(20_000) }, threadId);
        yield* store.close();

        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-error"), "utf8");
        const records = contents
          .trim()
          .split("\n")
          .map((line) => decodeUnknownJson(parseLogLine(line).payload));
        assert.isBelow(Buffer.byteLength(contents), 64 * 1_024);
        assert.equal(records.length, 2);
        assert.nestedPropertyVal(records[0], "params.threadId", "native-thread");
        assert.nestedPropertyVal(records[0], "params.turnId", "native-turn");
        assert.nestedPropertyVal(
          records[0],
          "params.error.message",
          "The provider is unavailable.",
        );
        assert.nestedPropertyVal(records[0], "params.error.code", "overloaded");
        assert.propertyVal(records[1], "id", "escaped");
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("bounds canonical diff snapshots before serializing their duplicate payloads", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const threadId = ThreadId.make("large-diff");
      const diff = "diff-payload".repeat(128 * 1_024);
      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        yield* store.logger("canonical").write(
          {
            type: "turn.diff.updated",
            threadId,
            turnId: "native-turn",
            raw: { method: "turn/diff/updated", payload: { diff } },
            payload: { unifiedDiff: diff },
          },
          threadId,
        );
        yield* store.close();
        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-diff"), "utf8");
        assert.isBelow(Buffer.byteLength(contents), 2_048);
        const record = decodeUnknownJson(parseLogLine(contents.trim()).payload);
        assert.propertyVal(record, "type", "turn.diff.updated");
        assert.propertyVal(record, "threadId", threadId);
        assert.propertyVal(record, "turnId", "native-turn");
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("serializes concurrent first writes for the same segment", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "provider-canonical.ndjson");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const logger = store.logger("canonical");

        yield* Effect.all(
          [
            logger.write({ id: "evt-concurrent-1" }, null),
            logger.write({ id: "evt-concurrent-2" }, null),
          ],
          { concurrency: "unbounded" },
        );
        yield* store.close();

        const globalPath = ownedLogPath(basePath, "_global");
        assert.equal(NodeFS.existsSync(globalPath), true);
        const lines = NodeFS.readFileSync(globalPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => parseLogLine(line));

        assert.equal(lines.length, 2);
        assert.deepEqual(lines.map((line) => line.payload).toSorted(), [
          '{"id":"evt-concurrent-1"}',
          '{"id":"evt-concurrent-2"}',
        ]);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("rotates per-thread files when max size is exceeded", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "provider-native.ndjson");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, {
          maxBytes: 120,
          maxFiles: 2,
          batchWindowMs: 0,
        });
        const native = store.logger("native");
        const canonical = store.logger("canonical");

        for (let index = 0; index < 10; index += 1) {
          const logger = index % 2 === 0 ? native : canonical;
          yield* logger.write(
            {
              type: "session.started",
              threadId: "provider-thread-rotate",
              id: `evt-${index}`,
              payload: "x".repeat(40),
            },
            ThreadId.make("thread-rotate"),
          );
        }
        yield* store.close();

        const fileStem = NodePath.basename(ownedLogPath(basePath, "thread-rotate"));
        const matchingFiles = NodeFS.readdirSync(tempDir)
          .filter((entry) => entry === fileStem || entry.startsWith(`${fileStem}.`))
          .toSorted();

        assert.equal(
          matchingFiles.some((entry) => entry === `${fileStem}.1`),
          true,
        );
        assert.equal(
          matchingFiles.some((entry) => entry === fileStem || entry === `${fileStem}.2`),
          true,
        );
        assert.equal(
          matchingFiles.some((entry) => entry === `${fileStem}.3`),
          false,
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("counts abandoned rotation payloads toward the log budget", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const abandoned = ownedLogPath(basePath, "abandoned");
      const unrelated = ownedLogPath(basePath, "unrelated");
      const rotation = [
        `${abandoned}.rotating`,
        `${abandoned}.rotating.oldest`,
        `${abandoned}.rotating.json`,
        `${abandoned}.2`,
      ];

      try {
        for (const file of rotation) {
          NodeFS.writeFileSync(file, "pending");
          NodeFS.utimesSync(file, 1, 1);
        }
        NodeFS.truncateSync(rotation[0]!, 512 * 1024 * 1024);
        NodeFS.utimesSync(rotation[0]!, 1, 1);
        NodeFS.writeFileSync(unrelated, "unrelated");
        NodeFS.utimesSync(unrelated, 2, 2);

        const store = yield* makeEventNdjsonLogStore(basePath);
        yield* store.close();
        assert.equal(
          rotation.some((file) => NodeFS.existsSync(file)),
          false,
        );
        assert.equal(NodeFS.readFileSync(unrelated, "utf8"), "unrelated");
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("retires a thread log once a retention interval passes without writes", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const finishedPath = ownedLogPath(basePath, "finished");
      const activePath = ownedLogPath(basePath, "active");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, {
          batchWindowMs: 0,
        });
        const logger = store.logger("native");

        yield* logger.write({ id: "finished-first" }, ThreadId.make("finished"));
        yield* TestClock.adjust("5 minutes");
        yield* logger.write({ id: "active-first" }, ThreadId.make("active"));
        assert.equal(NodeFS.existsSync(finishedPath), true);
        NodeFS.truncateSync(finishedPath, 512 * 1024 * 1024 + 1);

        yield* TestClock.adjust("5 minutes");
        yield* logger.write({ id: "active-second" }, ThreadId.make("active"));
        assert.equal(NodeFS.existsSync(finishedPath), false);
        assert.equal(NodeFS.existsSync(activePath), true);

        yield* logger.write({ id: "finished-again" }, ThreadId.make("finished"));
        yield* store.close();
        assert.deepEqual(
          NodeFS.readFileSync(finishedPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => parseLogLine(line).payload),
          ['{"id":"finished-again"}'],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("attributes batches that were written before a later chunk fails", () =>
    Effect.gen(function* () {
      const records: ReadonlyArray<PendingRecord> = [
        {
          stream: "native",
          threadSegment: "thread",
          line: "first",
          bytes: 5,
        },
        {
          stream: "canonical",
          threadSegment: "thread",
          line: "second",
          bytes: 6,
        },
      ];
      const attributed: Array<PendingRecord> = [];
      let writes = 0;

      const result = yield* writeBatchedMessages(
        {
          write: () => {
            writes += 1;
            return writes === 2
              ? Effect.fail(
                  new RotatingFileSinkError({
                    operation: "write",
                    filePath: "test.log",
                    cause: "simulated disk exhaustion",
                  }),
                )
              : Effect.void;
          },
        },
        records,
        5,
        (written) => attributed.push(...written),
      ).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      assert.deepEqual(attributed, [records[0]]);
    }),
  );

  it.effect(
    "keeps unrelated work responsive and drains before close while a disk write is held",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-provider-log-"));
        const basePath = NodePath.join(tempDir, "events.log");
        const fs = yield* FileSystem.FileSystem;
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let writes = 0;
        try {
          const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 }).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              writeFile: (filePath, content, options) =>
                Effect.gen(function* () {
                  if (++writes === 1) {
                    yield* Deferred.succeed(started, undefined);
                    yield* Deferred.await(release);
                  }
                  yield* fs.writeFile(filePath, content, options);
                }),
            }),
          );
          const first = yield* store
            .logger("native")
            .write({ id: "first" }, ThreadId.make("held"))
            .pipe(Effect.forkChild);
          yield* Deferred.await(started);
          const closed = yield* Deferred.make<void>();
          const close = yield* store
            .close()
            .pipe(Effect.andThen(Deferred.succeed(closed, undefined)), Effect.forkChild);
          assert.equal(yield* Deferred.isDone(closed), false);

          const heartbeat = yield* Deferred.make<void>();
          yield* Effect.forkChild(Deferred.succeed(heartbeat, undefined));
          yield* Deferred.await(heartbeat);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(first);
          yield* Fiber.join(close);
          assert.include(
            NodeFS.readFileSync(ownedLogPath(basePath, "held"), "utf8"),
            '{"id":"first"}',
          );
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );
});
