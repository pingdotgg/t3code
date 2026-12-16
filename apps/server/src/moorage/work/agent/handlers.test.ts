import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type MoorageWorkActor,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";
import { liveThreadsLayer } from "../../../mcp/McpToolAccess.testkit.ts";
import * as ProductsDatabase from "../../products/ProductsDatabase.ts";
import * as ProductStore from "../../products/ProductStore.ts";
import * as WorkDatabase from "../WorkDatabase.ts";
import * as WorkStore from "../WorkStore.ts";
import * as WorkHandlers from "./handlers.ts";
import { WorkToolkit } from "./tools.ts";

const HOME = EnvironmentId.make("home");
const THREAD = ThreadId.make("Fix sharing");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: HOME,
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const layerWork = WorkStore.layer.pipe(
  Layer.provide(WorkDatabase.layerMemory),
  Layer.provideMerge(ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory))),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "moorage-work-tools-test-" }).pipe(
      Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
    ),
  ),
);

const setup = Effect.gen(function* () {
  const built = yield* Layer.build(
    McpToolAccess.HandlersLayer.layer(WorkHandlers.layer).pipe(
      Layer.provideMerge(layerWork),
      Layer.provideMerge(liveThreadsLayer),
    ),
  );
  const toolkit = yield* WorkToolkit.pipe(Effect.provideContext(built));
  const call = <Name extends keyof typeof WorkToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["orchestration", "work"],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((chunk) => chunk.at(-1)!.result as Tool.Success<(typeof WorkToolkit.tools)[Name]>),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities)),
      Effect.provideContext(built),
    );
  const products = yield* ProductStore.ProductStore.pipe(Effect.provideContext(built));
  const product = yield* products.addProduct({ name: "Wayfarer", areas: ["sharing"] });
  yield* products.addProject({
    product: product.slug,
    repository: "github.com/example/wayfarer-app",
  });
  const store = yield* WorkStore.WorkStore.pipe(Effect.provideContext(built));
  return { call, store };
});

describe("Work tools", () => {
  it("offer no way to copy or remove", () => {
    assert.deepStrictEqual(Object.keys(WorkToolkit.tools), [
      "work_list",
      "work_read",
      "work_file",
      "work_update",
      "work_decide",
      "work_mark_done",
      "work_note",
      "work_record_landing",
      "work_link_pull_request",
      "work_attach",
    ]);
  });

  it.effect("file a Bug in the calling thread, and stamp the agent and its thread on it", () =>
    Effect.gen(function* () {
      const { call, store } = yield* setup;
      const filed = yield* call("work_file", {
        project: "wayfarer-app",
        kind: "bug",
        title: "A shared trip opens after its link ended",
        area: "sharing",
        requirements: [{ text: "An ended link does not open the trip." }],
        acceptance: [{ text: "Opening an ended link shows that it ended.", covers: [1] }],
      });
      assert.deepInclude(filed, { kind: "bug", state: "proposed", revision: 1 });

      const agent: MoorageWorkActor = {
        type: "agent",
        name: "codex in “Fix sharing”",
        client: "codex",
        thread: { environmentId: HOME, threadId: THREAD },
      };
      const { item } = yield* store.get(filed.number);
      assert.deepStrictEqual(item.createdBy, agent);
      assert.deepStrictEqual(item.timeline[0]?.by, agent);
      const read = yield* call("work_read", { number: filed.number });
      assert.deepStrictEqual(read.threads, [
        { environmentId: HOME, threadId: THREAD, how: "filed" },
      ]);

      yield* call("work_update", {
        number: filed.number,
        expectedRevision: 1,
        title: "An ended link still opens a shared trip",
      });
      const changed = (yield* store.get(filed.number)).item;
      assert.deepStrictEqual(
        changed.notes.map(({ text, by }) => ({ text, by })),
        [{ text: "Changed the title.", by: agent }],
      );

      const listed = yield* call("work_list", { query: "ended link" });
      assert.deepStrictEqual(
        listed.items.map(({ number }) => number),
        [filed.number],
      );
      assert.deepStrictEqual(
        listed.projects.map(({ slug, areas }) => ({ slug, areas })),
        [{ slug: "wayfarer-app", areas: ["sharing"] }],
      );

      const story = yield* store.create(
        { project: "wayfarer-app", kind: "story", title: "Trips can be shared" },
        { type: "person", name: null },
      );
      assert.deepStrictEqual(yield* call("work_attach", { number: story.number }), {
        number: story.number,
        how: "worked_on",
      });
    }),
  );

  it.effect("plan a Feature with its Stories, and move an item only where its kind may go", () =>
    Effect.gen(function* () {
      const { call, store } = yield* setup;
      const project = "wayfarer-app";
      const feature = yield* call("work_file", {
        project,
        kind: "feature",
        title: "Shared trip links end",
        requirements: [{ text: "A link can be set to end on a date." }],
      });
      const story = yield* call("work_file", {
        project,
        kind: "story",
        title: "A shared trip link can be set to end on a date",
        parent: feature.number,
      });
      const epic = yield* call("work_file", { project, kind: "epic", title: "Sharing trips" });
      assert.deepStrictEqual(
        [feature, story, epic].map(({ kind, state }) => ({ kind, state })),
        [
          { kind: "feature", state: "proposed" },
          { kind: "story", state: "proposed" },
          { kind: "epic", state: "proposed" },
        ],
      );
      assert.strictEqual((yield* store.get(story.number)).item.parent, feature.number);

      const refused = yield* call("work_file", {
        project,
        kind: "feature",
        title: "Under a Story",
        parent: story.number,
      }).pipe(Effect.flip);
      assert.deepInclude(refused, { _tag: "MoorageWorkRejectedError", reason: "kind-parent" });
      const notUnderEpic = yield* call("work_update", {
        number: story.number,
        expectedRevision: story.revision,
        parent: epic.number,
      }).pipe(Effect.flip);
      assert.deepInclude(notUnderEpic, { _tag: "MoorageWorkRejectedError", reason: "kind-parent" });

      yield* call("work_update", {
        number: feature.number,
        expectedRevision: feature.revision,
        parent: epic.number,
      });
      assert.strictEqual((yield* store.get(feature.number)).item.parent, epic.number);

      // What a Story covers are its Feature's requirements, so taking it out drops them.
      const covering = yield* store.update(
        { number: story.number, expectedRevision: story.revision, covers: [1] },
        { type: "person", name: null },
      );
      yield* call("work_update", {
        number: story.number,
        expectedRevision: covering.revision,
        parent: null,
      });
      const out = (yield* store.get(story.number)).item;
      assert.deepInclude(out, { parent: null, covers: [] });
      assert.deepStrictEqual(
        out.notes.map(({ text }) => text),
        ["Changed the parent."],
      );
    }),
  );

  it.effect("accept, reject and mark Done as the agent, without words", () =>
    Effect.gen(function* () {
      const { call, store } = yield* setup;
      const project = "wayfarer-app";
      const feature = yield* call("work_file", { project, kind: "feature", title: "Trip links" });
      const accepted = yield* call("work_decide", {
        number: feature.number,
        expectedRevision: feature.revision,
        decision: "accept",
      });
      assert.strictEqual(accepted.state, "accepted");
      const done = yield* call("work_mark_done", {
        number: feature.number,
        expectedRevision: accepted.revision,
      });
      assert.strictEqual(done.state, "done");
      const { item } = yield* store.get(feature.number);
      assert.deepInclude(item.decisions[0]?.by, { type: "agent", client: "codex" });
      assert.deepInclude(item.done?.by, { type: "agent", client: "codex" });

      const bug = yield* call("work_file", { project, kind: "bug", title: "A link ends early" });
      const rejected = yield* call("work_decide", {
        number: bug.number,
        expectedRevision: bug.revision,
        decision: "reject",
        words: "Not a bug.",
      });
      assert.strictEqual(rejected.state, "rejected");
    }),
  );

  it.effect("are refused to a session without Work, and leave the item as it was", () =>
    Effect.gen(function* () {
      const { call } = yield* setup;
      const refused = yield* call(
        "work_file",
        { project: "wayfarer-app", kind: "story", title: "Trips can be shared" },
        ["orchestration"],
      ).pipe(Effect.flip);
      assert.strictEqual(refused._tag, "McpCapabilityUnavailableError");
      const listed = yield* call("work_list", {});
      assert.deepStrictEqual(listed.items, []);
    }),
  );
});
