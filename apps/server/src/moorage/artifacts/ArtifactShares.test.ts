import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import { assert, describe, it } from "@effect/vitest";
import { MOORAGE_ARTIFACT_SHARE_ROUTE } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter } from "effect/http";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import { keepContent, layerPlatform } from "./artifacts.testkit.ts";
import * as ArtifactShares from "./ArtifactShares.ts";
import * as artifactShareHttp from "./artifactShareHttp.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

const DAY = 24 * 60 * 60 * 1000;
// Past any clock a test runs at, so the route's own clock finds it open.
const FAR = Date.parse("2999-01-01T00:00:00.000Z");

const layer = ArtifactShares.layer.pipe(
  Layer.provideMerge(ArtifactStore.layer),
  Layer.provideMerge(MoorageDatabase.layerMemory),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerPlatform),
);

describe("ArtifactShares", () => {
  it.effect("opens its version until it ends, is switched off or goes to the bin for good", () =>
    Effect.gen(function* () {
      const shares = yield* ArtifactShares.ArtifactShares;
      const store = yield* ArtifactStore.ArtifactStore;
      const drawing = yield* keepContent("drawing", "lines", { name: "drawing.png" });
      const later = yield* keepContent("later", "more lines", { name: "drawing.png" });

      const { token } = yield* shares.share(drawing, DAY);
      assert.strictEqual((yield* shares.open(token))?.sizeBytes, "lines".length);
      // The link names one version; a newer one is not shown through it.
      assert.strictEqual((yield* store.versionsOf(later)).length, 2);
      assert.isNull(yield* shares.of(later));
      const [id] = token.split(".");
      assert.isNull(yield* shares.open(`${id}.${"A".repeat(22)}`));
      assert.isNull(yield* shares.open(`${id}`));

      // A new end keeps the address.
      assert.strictEqual((yield* shares.share(drawing, 2 * DAY)).token, token);
      yield* TestClock.adjust(2 * DAY);
      assert.isNull(yield* shares.open(token));
      assert.isNull(yield* shares.of(drawing));
      assert.strictEqual(
        (yield* shares.share(drawing, DAY).pipe(Effect.flip))._tag,
        "MoorageArtifactRejectedError",
      );

      const again = (yield* shares.share(drawing, 3 * DAY)).token;
      assert.notStrictEqual(again, token);
      assert.isNull(yield* shares.open(token));
      assert.strictEqual(yield* shares.stop(drawing), 1);
      assert.isNull(yield* shares.open(again));

      const binned = (yield* shares.share(drawing, 3 * DAY)).token;
      yield* store.remove([drawing]);
      assert.isNull(yield* shares.open(binned));
      // Bringing it back keeps the link off.
      yield* store.bringBack([drawing]);
      assert.isNull(yield* shares.open(binned));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("serves a shared file without signing in, and nothing once it is off", () =>
    Effect.gen(function* () {
      const context = yield* Layer.build(layer);
      const { handler, dispose } = HttpRouter.toWebHandler(
        artifactShareHttp.layer.pipe(
          Layer.provideMerge(NodeHttpPlatform.layer),
          Layer.provideMerge(Layer.succeedContext(context)),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));
      const get = (token: string) =>
        Effect.promise(() =>
          handler(new Request(`http://localhost${MOORAGE_ARTIFACT_SHARE_ROUTE}/${token}`)),
        );
      const shared = Effect.fnUntraced(function* (number: number) {
        const shares = yield* ArtifactShares.ArtifactShares;
        return (yield* shares.share(number, FAR)).token;
      });
      const run = <A, E>(effect: Effect.Effect<A, E, ArtifactShares.ArtifactShares>) =>
        effect.pipe(Effect.provideContext(context));

      const page = yield* keepContent("page", "<script>alert(1)</script>", {
        name: "page.html",
        mimeType: "text/html",
      }).pipe(Effect.provideContext(context));
      const token = yield* run(shared(page));
      const open = yield* get(token);
      assert.strictEqual(open.status, 200);
      assert.strictEqual(yield* Effect.promise(() => open.text()), "<script>alert(1)</script>");
      assert.strictEqual(open.headers.get("cache-control"), "no-store");
      assert.include(open.headers.get("content-security-policy") ?? "", "sandbox");

      yield* run(Effect.flatMap(ArtifactShares.ArtifactShares, (shares) => shares.stop(page)));
      const off = yield* get(token);
      assert.strictEqual(off.status, 404);
      assert.strictEqual(off.headers.get("cache-control"), "no-store");

      const ended = yield* run(shared(page));
      yield* Effect.flatMap(
        MoorageDatabase.MoorageDatabase,
        ({ sql }) => sql`UPDATE artifact_shares SET until = 1`,
      ).pipe(Effect.provideContext(context));
      assert.strictEqual((yield* get(ended)).status, 404);
    }).pipe(Effect.scoped),
  );
});
