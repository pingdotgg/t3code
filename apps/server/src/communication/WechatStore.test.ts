import * as Layer from "effect/Layer";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Store from "./WechatStore.ts";
import { RuntimeRequestId, ThreadId } from "@t3tools/contracts";

it.effect("persists an inbox before the cursor, deduplicates replays and fences consumers", () =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const store = yield* Store.WechatStore;
    const sql = yield* SqlClient.SqlClient;
    assert.isTrue(yield* store.lease("first", 0));
    assert.isFalse(yield* store.lease("second", 1));
    yield* store.release("first");
    assert.isTrue(yield* store.lease("second", 1));
    yield* sql`DELETE FROM wechat_lease`;
    assert.isTrue(yield* store.lease("after-clone", 0));
    yield* sql`INSERT INTO wechat_connection (id, payload) VALUES (1, '{"generation":"g","cursor":""}')`;
    for (let n = 0; n < 2; n++)
      yield* store
        .receive("g", [{ id: "message", text: "hello" }], "after")
        .pipe(Effect.withTracer(tracer));
    const receiveSpans = spans.filter((span) => span.name === "WechatStore.receive");
    assert.equal(receiveSpans.length, 2);
    assert.isTrue(receiveSpans.every((span) => span.attributes.get("t3.trace.routine") === true));
    assert.equal((yield* store.inbox("g")).length, 1);
    assert.equal(
      (yield* sql<{
        cursor: string;
      }>`SELECT json_extract(payload, '$.cursor') AS cursor FROM wechat_connection`)[0]?.cursor,
      "after",
    );
    yield* store.complete("g:message");
    assert.equal((yield* store.inbox("g")).length, 0);
  }).pipe(Effect.provide(Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect(
  "retains proactive deliveries, deduplicates terminal events and recovers ambiguous sends",
  () =>
    Effect.gen(function* () {
      const store = yield* Store.WechatStore;
      yield* store.enqueue("g", "run:1", "result", 1);
      yield* store.enqueue("g", "run:1", "result", 2);
      let rows = yield* store.deliveries("g");
      assert.equal(rows.length, 1);
      assert.isNull(rows[0]?.request);
      yield* store.updateDelivery(rows[0]!.id, "sending");
      yield* store.recover;
      rows = yield* store.deliveries("g");
      assert.equal(rows[0]?.status, "unknown");
      assert.equal(rows[0]?.attempts, 1);
      yield* store.enqueue("g", "later", "notification", 3);
      yield* store.pause("g");
      assert.equal(
        (yield* store.deliveries("g")).find((row) => row.id.includes("later"))?.status,
        "failed",
      );
      const request = {
        threadId: ThreadId.make("thread"),
        requestId: RuntimeRequestId.make("request"),
      };
      yield* store.enqueue("g", "request", "x".repeat(3501), 4, request);
      const chunks = (yield* store.deliveries("g")).filter((row) => row.request !== null);
      assert.equal(chunks.length, 2);
      for (const chunk of chunks) assert.deepEqual(chunk.request, request);
      yield* store.updateDelivery(chunks[0]!.id, "sent");
      yield* store.enqueue("other", "request", "other generation", 5, request);
      yield* store.enqueue("g", "unrelated", "manual push", 6);
      yield* store.discardRequest("g", request.requestId);
      const remaining = yield* store.deliveries("g");
      assert.deepEqual(
        remaining.filter((row) => row.request !== null).map((row) => row.status),
        ["sent"],
      );
      assert.isTrue(remaining.some((row) => row.text === "manual push"));
      assert.equal((yield* store.deliveries("other")).length, 1);
    }).pipe(Effect.provide(Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("bounds terminal deliveries and completed inbox rows", () =>
  Effect.gen(function* () {
    const store = yield* Store.WechatStore;
    const sql = yield* SqlClient.SqlClient;
    for (let n = 0; n < 60; n++) {
      const status = n % 3 === 0 ? "sent" : n % 3 === 1 ? "failed" : "unknown";
      yield* store.enqueue("g", `item-${n}`, "text", n + 1);
      yield* store.updateDelivery(`g:item-${n}:0`, status);
    }
    yield* store.enqueue("g", "fresh", "text", 100);
    const terminal = yield* sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM wechat_deliveries WHERE generation = 'g' AND status IN ('sent', 'failed', 'unknown')`;
    assert.equal(terminal[0]?.count, 50);
    const pending = yield* sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM wechat_deliveries WHERE generation = 'g' AND status = 'pending'`;
    assert.equal(pending[0]?.count, 1);

    const messages = Array.from({ length: 205 }, (_, index) => ({
      id: `m-${index}`,
      text: "payload",
    }));
    yield* store.receive("g", messages, "cursor");
    for (const message of messages) yield* store.complete(`g:${message.id}`);
    const completed = yield* sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM wechat_inbox WHERE done = 1`;
    assert.equal(completed[0]?.count, 200);
    const newest = yield* sql<{
      id: string;
    }>`SELECT id FROM wechat_inbox WHERE done = 1 ORDER BY rowid DESC LIMIT 1`;
    assert.equal(newest[0]?.id, "g:m-204");

    const pausedMessages = Array.from({ length: 205 }, (_, index) => ({
      id: `p-${index}`,
      text: "payload",
    }));
    yield* store.receive("p", pausedMessages, "cursor");
    yield* store.pause("p");
    const afterPause = yield* sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM wechat_inbox WHERE done = 1`;
    assert.equal(afterPause[0]?.count, 200);
  }).pipe(Effect.provide(Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("invalidates the cached connection on lease contention, takeover and cache TTL", () =>
  Effect.gen(function* () {
    const store = yield* Store.WechatStore;
    const sql = yield* SqlClient.SqlClient;
    const connection = (generation: string, sequence: number) => ({
      generation,
      botId: "bot",
      userId: "user",
      baseUrl: "https://example.test",
      threadId: null,
      projectId: null,
      enabled: true,
      activated: true,
      pushEnabled: true,
      pushAllThreads: false,
      cursor: "",
      sequence,
      enabledAt: 0,
    });
    const write = (value: ReturnType<typeof connection>) =>
      sql`INSERT INTO wechat_connection (id, payload) VALUES (1, ${JSON.stringify(value)}) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload`;
    yield* TestClock.setTime(0);
    yield* store.save(connection("cached", 1));
    assert.equal((yield* store.connection)?.generation, "cached");

    // Another process writes while it holds the lease, so this process's lease fails.
    yield* write(connection("other", 2));
    yield* sql`INSERT INTO wechat_lease (id, owner, expires_at) VALUES (1, 'other', 5000) ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at`;
    assert.isFalse(yield* store.lease("first", 1000));
    assert.equal((yield* store.connection)?.generation, "other");

    // The other lease expired: taking it over invalidates the cache again.
    yield* write(connection("taken-over", 3));
    assert.isTrue(yield* store.lease("first", 6000));
    assert.equal((yield* store.connection)?.generation, "taken-over");

    // A write from another process stays hidden within the TTL and appears once it expires.
    yield* write(connection("expired-cache", 4));
    assert.equal((yield* store.connection)?.generation, "taken-over");
    yield* TestClock.setTime(6_000);
    assert.equal((yield* store.connection)?.generation, "expired-cache");
  }).pipe(Effect.provide(Store.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);
