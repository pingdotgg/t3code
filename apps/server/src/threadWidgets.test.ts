import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "./config.ts";
import * as ThreadWidgets from "./threadWidgets.ts";

const layer = ThreadWidgets.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      NodeCrypto.layerSecureRandom,
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-widgets-" }),
    ),
  ),
  Layer.provideMerge(NodeServices.layer),
);

it.layer(layer)("ThreadWidgetService", (it) => {
  it.effect(
    "keeps a widget's data when its page is published again, and opens it to one agent",
    () =>
      Effect.gen(function* () {
        const widgets = yield* ThreadWidgets.ThreadWidgetService;
        const [builder, agent, stranger] = ["builder", "agent", "stranger"].map((id) =>
          ThreadId.make(id),
        ) as [ThreadId, ThreadId, ThreadId];
        const page = { threadId: builder, name: "Jobs", html: "<p>1</p>" };
        const first = yield* widgets.publish({
          ...page,
          data: { jobs: { a: { stage: "Applied", note: "x" }, b: { stage: "Saved" } } },
        });
        yield* widgets.change(first.id, {
          type: "data",
          patch: { jobs: { a: { stage: "Offer", note: null }, b: null } },
        });
        const again = yield* widgets.publish({ ...page, html: "<p>2</p>", data: { jobs: {} } });
        assert.strictEqual(again.id, first.id);
        assert.isFalse(again.created);
        assert.deepStrictEqual(again.data, { jobs: { a: { stage: "Offer" } } });

        yield* widgets.change(first.id, { type: "set", linkedThreadId: agent });
        assert.lengthOf(yield* widgets.forAgent(agent), 1);
        assert.lengthOf(yield* widgets.forAgent(stranger), 0);
        const linked = yield* widgets.publish({ ...page, threadId: agent });
        assert.strictEqual(linked.id, first.id);
        assert.deepStrictEqual(linked.data, again.data);
        const twin = yield* widgets.publish({ ...page, threadId: stranger });
        yield* widgets.change(twin.id, { type: "set", linkedThreadId: agent });
        const unclear = yield* Effect.flip(widgets.publish({ ...page, threadId: agent }));
        assert.include(unclear.message, "Pass the id");
        yield* widgets.change(twin.id, { type: "remove" });
        yield* widgets.change(first.id, { type: "set", linkedThreadId: null });
        assert.lengthOf(yield* widgets.forAgent(agent), 0);

        const tooMuch = yield* Effect.flip(
          widgets.publish({ ...page, name: "Big", data: { text: "x".repeat(600 * 1024) } }),
        );
        assert.include(tooMuch.message, "512 KB");

        yield* widgets.change(first.id, { type: "remove" });
        assert.lengthOf(yield* widgets.forAgent(builder), 0);
      }),
  );

  it.effect("sends subscribers what changed, and leaves nothing of a deleted thread", () =>
    Effect.gen(function* () {
      const widgets = yield* ThreadWidgets.ThreadWidgetService;
      const fileSystem = yield* FileSystem.FileSystem;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const [deleted, kept] = [ThreadId.make("deleted"), ThreadId.make("kept")];
      const page = { threadId: deleted, name: "Jobs", html: "<p>1</p>" };
      const first = yield* widgets.publish(page);
      const second = yield* widgets.publish({ ...page, name: "Bugs" });
      const other = yield* widgets.publish({ ...page, threadId: kept });
      yield* widgets.change(other.id, { type: "set", linkedThreadId: deleted });

      const pull = yield* Stream.toPull(widgets.subscribe(deleted));
      const [all] = yield* pull;
      assert.deepStrictEqual(
        all.widgets.map(({ id }) => id),
        [first.id, second.id],
      );
      yield* widgets.change(first.id, { type: "data", patch: { a: 1 } });
      yield* widgets.change(first.id, { type: "data", patch: { b: 2 } });
      yield* widgets.change(second.id, { type: "remove" });
      const [changed] = yield* pull;
      assert.deepInclude(changed, { type: "changed", removed: [second.id] });
      assert.deepStrictEqual(
        changed.widgets.map(({ data }) => data),
        [{ a: 1, b: 2 }],
      );

      yield* widgets.deleteForThread(deleted);
      assert.deepStrictEqual(yield* pull, [{ type: "changed", widgets: [], removed: [first.id] }]);
      assert.deepStrictEqual(
        (yield* widgets.forAgent(deleted)).map(({ id }) => id),
        [other.id],
      );
      assert.lengthOf(yield* fileSystem.readDirectory(attachmentsDir), 1);
    }),
  );

  it.effect("brings widgets back in order after a restart, without the ones it cannot read", () =>
    Effect.gen(function* () {
      const widgets = yield* ThreadWidgets.ThreadWidgetService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const threadId = ThreadId.make("restarted");
      const page = { threadId, html: "<p>1</p>" };
      const publish = (name: string) =>
        widgets.publish({ ...page, name, path: `/apps/${name}.html` });
      const jobs = yield* publish("Jobs");
      const damaged = yield* publish("Bugs");
      yield* publish("Timer");
      yield* widgets.change(jobs.id, { type: "data", patch: { a: 1 } });
      yield* fileSystem.writeFileString(
        path.join(stateDir, "widgets", `${damaged.id}.json`),
        '{"order":',
      );

      const after = yield* ThreadWidgets.ThreadWidgetService.pipe(
        Effect.flatMap((restarted) => restarted.forAgent(threadId)),
        Effect.provide(Layer.fresh(ThreadWidgets.layer)),
      );
      assert.deepStrictEqual(
        after.map(({ name, data, path }) => ({ name, data, path })),
        [
          { name: "Jobs", data: { a: 1 }, path: "/apps/Jobs.html" },
          { name: "Timer", data: {}, path: "/apps/Timer.html" },
        ],
      );
    }),
  );
});
