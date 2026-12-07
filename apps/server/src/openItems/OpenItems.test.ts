import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { MessageId, OpenItemId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OpenItems from "./OpenItems.ts";

const asker = ThreadId.make("thread-asker");
const worker = ThreadId.make("thread-worker");
const other = ThreadId.make("thread-other");

const layer = OpenItems.layer.pipe(
  Layer.provide(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
);

it.layer(layer)("OpenItems", (it) => {
  it.effect("tracks an item from creation through progress to its close", () =>
    Effect.gen(function* () {
      const openItems = yield* OpenItems.OpenItems;
      const text = "  please fix the sidebar\n";
      const created = yield* openItems.create({
        text,
        kind: "request",
        askerThreadId: asker,
        blockedOnThreadId: worker,
      });
      const unrelated = yield* openItems.create({
        text: "a question nobody else is on",
        kind: "question",
        askerThreadId: other,
      });

      yield* TestClock.adjust("1 minute");
      const { updatedAt } = yield* openItems.progress({
        itemId: created.itemId,
        note: "found the cause",
        byThreadId: worker,
      });
      assert.notStrictEqual(updatedAt, created.createdAt);

      // A thread sees what it asked and what waits on it.
      for (const threadId of [asker, worker]) {
        assert.deepStrictEqual(yield* openItems.list({ state: "open", threadId }), [
          {
            itemId: created.itemId,
            text,
            kind: "request",
            askerThreadId: asker,
            blockedOnThreadId: worker,
            createdAt: created.createdAt,
            lastProgressAt: updatedAt,
            lastNote: "found the cause",
            state: "open",
          },
        ]);
      }
      assert.deepStrictEqual(
        (yield* openItems.list({ state: "open" })).map((item) => item.itemId),
        [created.itemId, unrelated.itemId],
      );

      yield* TestClock.adjust("1 minute");
      const closed = yield* openItems.close({
        itemId: created.itemId,
        resolution: "done",
        note: "shipped",
      });
      assert.strictEqual(closed.state, "closed");
      assert.strictEqual(closed.resolution, "done");
      assert.strictEqual(closed.lastNote, "shipped");

      // A second close keeps the first one's resolution and time.
      yield* TestClock.adjust("1 minute");
      const again = yield* openItems.close({ itemId: created.itemId, resolution: "dropped" });
      assert.deepStrictEqual(again, closed);

      assert.deepStrictEqual(yield* openItems.list({ state: "open", threadId: asker }), []);
      assert.deepStrictEqual(yield* openItems.list({ state: "closed", threadId: worker }), [
        closed,
      ]);
      assert.deepStrictEqual(
        (yield* openItems.list({ state: "open" })).map((item) => item.itemId),
        [unrelated.itemId],
      );

      // Closed items come newest closed first, as many as the limit allows.
      yield* TestClock.adjust("1 minute");
      yield* openItems.close({ itemId: unrelated.itemId, resolution: "superseded" });
      assert.deepStrictEqual(
        (yield* openItems.list({ state: "closed", limit: 1 })).map((item) => item.itemId),
        [unrelated.itemId],
      );
      assert.deepStrictEqual(
        (yield* openItems.list({ state: "closed" })).map((item) => item.itemId),
        [unrelated.itemId, created.itemId],
      );
    }),
  );

  it.effect("refuses progress and closes on an unknown item", () =>
    Effect.gen(function* () {
      const openItems = yield* OpenItems.OpenItems;
      const itemId = OpenItemId.make("open-item:missing");
      const progress = yield* Effect.flip(
        openItems.progress({ itemId, note: "x", byThreadId: asker }),
      );
      assert.strictEqual(progress._tag, "OpenItemNotFoundError");
      const close = yield* Effect.flip(openItems.close({ itemId, resolution: "done" }));
      assert.strictEqual(close._tag, "OpenItemNotFoundError");
    }),
  );

  it.effect("records a send's new item and its progress on items waiting on the sender", () =>
    Effect.gen(function* () {
      const openItems = yield* OpenItems.OpenItems;
      const sent = yield* openItems.recordSend({
        senderThreadId: asker,
        targetThreadId: worker,
        messageId: MessageId.make("message-ask"),
        message: "Please rename the button",
        openItem: { text: "rename the button to Cancel" },
      });
      const itemId = sent.openItemId;
      if (itemId === undefined) return assert.fail("the send recorded no item");
      const [item] = yield* openItems.list({ state: "open", threadId: worker });
      assert.strictEqual(item?.itemId, itemId);
      assert.strictEqual(item?.kind, "request");
      assert.strictEqual(item?.askerThreadId, asker);
      assert.strictEqual(item?.blockedOnThreadId, worker);
      assert.strictEqual(item?.lastProgressAt, null);

      // The asker writing again is no progress on its own item.
      assert.deepStrictEqual(
        yield* openItems.recordSend({
          senderThreadId: asker,
          targetThreadId: worker,
          messageId: MessageId.make("message-nudge"),
          message: "any news?",
        }),
        {},
      );
      // A third thread's message is no progress on it either.
      yield* openItems.recordSend({
        senderThreadId: other,
        targetThreadId: asker,
        messageId: MessageId.make("message-other"),
        message: "unrelated",
      });
      assert.strictEqual(
        (yield* openItems.list({ state: "open", threadId: worker }))[0]?.lastNote,
        null,
      );

      yield* TestClock.adjust("1 minute");
      const reply = `${"x".repeat(199)}😀 and more`;
      yield* openItems.recordSend({
        senderThreadId: worker,
        targetThreadId: asker,
        messageId: MessageId.make("message-reply"),
        message: reply,
      });
      const [progressed] = yield* openItems.list({ state: "open", threadId: worker });
      assert.strictEqual(progressed?.lastNote, `${"x".repeat(199)}😀`);
      assert.isNotNull(progressed?.lastProgressAt);

      // A closed item takes no more progress from sends.
      yield* openItems.close({ itemId, resolution: "done" });
      yield* openItems.recordSend({
        senderThreadId: worker,
        targetThreadId: asker,
        messageId: MessageId.make("message-late"),
        message: "late",
      });
      const closed = (yield* openItems.list({ state: "closed", threadId: worker })).find(
        (candidate) => candidate.itemId === itemId,
      );
      assert.strictEqual(closed?.lastNote, `${"x".repeat(199)}😀`);
    }),
  );
});
