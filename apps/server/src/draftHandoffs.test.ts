import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { type DraftHandoff, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as DraftHandoffs from "./draftHandoffs.ts";

const draft: DraftHandoff = {
  projectId: ProjectId.make("project"),
  text: "  Keep the indentation\n" + "x".repeat(300),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "my-model" },
  runtimeMode: "full-access",
  envMode: "worktree",
  branch: "feature",
  startFromOrigin: false,
};

it.effect(
  "only one desktop can take the previewed revision, and stale withdrawals spare newer edits",
  () =>
    Effect.gen(function* () {
      const service = yield* DraftHandoffs.DraftHandoffs;
      const old = yield* service.publish({ ...draft, text: "first" });
      const id = yield* service.publish(draft);
      yield* service.take({ id: old, discard: true });
      const preview = Option.getOrThrow(yield* Stream.runHead(service.previews));
      assert.strictEqual(preview?.id, id);
      assert.strictEqual(preview?.preview, draft.text.trim().slice(0, 140) + "...");
      const claims = yield* Effect.all(
        [service.take({ id, discard: false }), service.take({ id, discard: false })],
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(claims.filter(Boolean), [draft]);
      const expiring = yield* service.publish(draft);
      yield* TestClock.adjust("10 minutes");
      assert.isNull(yield* service.take({ id: expiring, discard: false }));
    }).pipe(Effect.provide(DraftHandoffs.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)))),
);
