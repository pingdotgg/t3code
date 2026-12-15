import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ArtifactComments from "./ArtifactComments.ts";
import { keepContent, layerPlatform } from "./artifacts.testkit.ts";
import * as ArtifactStore from "./ArtifactStore.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";

const layer = ArtifactComments.layer.pipe(
  Layer.provideMerge(ArtifactStore.layer),
  Layer.provideMerge(MoorageDatabase.layerMemory),
  Layer.provideMerge(layerPlatform),
);

it.effect("lets an agent comment only on what its own thread made", () =>
  Effect.gen(function* () {
    const comments = yield* ArtifactComments.ArtifactComments;
    const store = yield* ArtifactStore.ArtifactStore;
    const drawing = yield* keepContent("drawing", "lines");
    const listed = yield* store.list({});
    const agent = { type: "agent" as const, providerInstanceId: null };
    const other = ThreadId.make("thread-2");

    const refused = yield* comments
      .add({
        number: drawing,
        text: "Too dark",
        spot: null,
        spotWidth: null,
        madeBy: agent,
        threadId: other,
      })
      .pipe(Effect.flip);
    assert.strictEqual(refused._tag, "MoorageArtifactNotFoundError");

    const pinned = yield* comments.add({
      number: drawing,
      text: "Too dark",
      spot: { x: 0.25, y: 0.75 },
      spotWidth: null,
      madeBy: agent,
      threadId: ThreadId.make("thread-1"),
    });
    assert.deepStrictEqual(pinned.spot, { x: 0.25, y: 0.75 });
    const notTheirs = yield* comments
      .resolve({ id: pinned.id, resolved: true, threadId: other })
      .pipe(Effect.flip);
    assert.strictEqual(notTheirs._tag, "MoorageArtifactCommentNotFoundError");

    // A person resolves it, and can open it again.
    const resolved = yield* comments.resolve({ id: pinned.id, resolved: true, threadId: null });
    assert.isNotNull(resolved.resolvedAt);
    const reopened = yield* comments.resolve({ id: pinned.id, resolved: false, threadId: null });
    assert.isNull(reopened.resolvedAt);
    // Comments change no list, so connected lists do not all read theirs again.
    assert.strictEqual((yield* store.list({})).revision, listed.revision);

    yield* store.remove([drawing]);
    const binned = yield* comments
      .resolve({ id: pinned.id, resolved: true, threadId: null })
      .pipe(Effect.flip);
    assert.deepInclude(binned, { _tag: "MoorageArtifactRejectedError", reason: "in-bin" });
    assert.deepStrictEqual(
      (yield* comments.of(drawing)).map(({ id }) => id),
      [pinned.id],
    );
  }).pipe(Effect.provide(layer)),
);
