import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";

import * as HomeWidgets from "./homeWidgets.ts";
import * as Sqlite from "./persistence/Sqlite.ts";

const layer = HomeWidgets.layer.pipe(
  Layer.provideMerge(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
);

it.layer(layer)("HomeWidgetService", (it) => {
  it.effect("creates, updates, streams and deletes widgets", () =>
    Effect.gen(function* () {
      const widgets = yield* HomeWidgets.HomeWidgetService;
      const subscribed = yield* Deferred.make<void>();
      const lists = yield* widgets.subscribeList().pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.map(({ widgets }) => widgets.map((widget) => widget.title)),
        // Change signals coalesce, so a subscriber sees the latest list, not every step.
        Stream.takeUntil((titles) => titles.includes("Open PRs")),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);

      const threadId = ThreadId.make("thread-1");
      const created = yield* widgets.set({
        content: { title: "PRs", elements: [{ type: "text", text: "3", style: "metric" }] },
        threadId,
      });
      assert.strictEqual(created.threadId, threadId);

      // An update from outside a thread keeps the thread a tap opens.
      const updated = yield* widgets.set({
        id: created.id,
        content: {
          title: "Open PRs",
          elements: [{ type: "gauge", label: "Passing", value: 0.5, valueText: "1 of 2" }],
        },
      });
      assert.strictEqual(updated.id, created.id);
      assert.strictEqual(updated.threadId, threadId);
      assert.deepStrictEqual(updated.elements, [
        { type: "gauge", label: "Passing", value: 0.5, valueText: "1 of 2" },
      ]);

      const seen = yield* Fiber.join(lists);
      assert.deepStrictEqual(seen.at(-1), ["Open PRs"]);

      yield* widgets.delete(created.id);
      assert.deepStrictEqual((yield* widgets.list()).widgets, []);

      const missing = yield* widgets
        .set({
          id: created.id,
          content: { title: "Gone", elements: [{ type: "text", text: "x" }] },
        })
        .pipe(Effect.flip);
      assert.include(missing.message, "t3_widget_list");
    }),
  );

  it.effect("returns the saved widget without decoding unrelated widgets", () =>
    Effect.gen(function* () {
      const widgets = yield* HomeWidgets.HomeWidgetService;
      const sql = yield* SqlClient.SqlClient;
      const content = { title: "Notes", elements: [{ type: "text", text: "hello" }] } as const;
      const other = yield* widgets.set({ content });
      yield* sql`UPDATE home_widgets SET elements_json = '[{"type":"not-supported-in-this-version"}]' WHERE widget_id = ${other.id}`;
      const saved = yield* widgets.set({ content, threadId: ThreadId.make("thread-abc") });
      const edited = yield* widgets.set({
        id: saved.id,
        content: { ...content, title: "Updated" },
      });
      assert.deepStrictEqual(edited.elements, content.elements);
      assert.strictEqual(edited.title, "Updated");
      assert.strictEqual(edited.threadId, saved.threadId);
      assert.strictEqual(edited.createdAt, saved.createdAt);
      assert.isTrue(edited.updatedAt > saved.updatedAt);
      yield* widgets.delete(other.id);
      yield* widgets.delete(saved.id);
    }),
  );
  it.effect("bakes in phone edits only on the elements they were made on", () =>
    Effect.gen(function* () {
      const widgets = yield* HomeWidgets.HomeWidgetService;
      const refusal = yield* widgets
        .set({
          content: {
            title: "Refresh",
            elements: [
              { type: "button", label: "Refresh", action: { type: "prompt", text: "go" } },
            ],
          },
        })
        .pipe(Effect.flip);
      assert.include(refusal.message, "prompt button");

      const created = yield* widgets.set({
        content: {
          title: "Game",
          elements: [
            { type: "counter", label: "Home", value: 1 },
            { type: "list", toggleable: true, items: [{ text: "Warm up" }, { text: "Play" }] },
          ],
        },
        threadId: ThreadId.make("thread-2"),
      });
      const result = yield* widgets.applyEdits({
        id: created.id,
        items: [
          { element: 1, item: 0, text: "Warm up", done: true },
          // The agent renamed or reordered this item since the tap.
          { element: 1, item: 1, text: "Stretch", done: true },
        ],
        counters: [{ element: 0, label: "Home", value: 4 }],
      });
      const [edited] = (yield* widgets.list()).widgets;
      assert.deepStrictEqual(result, { applied: 2, updatedAt: edited?.updatedAt });
      assert.isTrue(edited!.updatedAt > created.updatedAt);
      assert.deepStrictEqual(edited?.elements, [
        { type: "counter", label: "Home", value: 4 },
        {
          type: "list",
          toggleable: true,
          items: [{ text: "Warm up", done: true }, { text: "Play" }],
        },
      ]);
      const skipped = yield* widgets.applyEdits({
        id: created.id,
        items: [],
        counters: [{ element: 0, label: "Away", value: 9 }],
      });
      assert.deepStrictEqual(skipped, { applied: 0 });
    }),
  );
});
