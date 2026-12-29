import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "./config.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as ThreadWidgets from "./threadWidgets.ts";

const layer = ThreadWidgets.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Sqlite.layerMemory,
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
});
