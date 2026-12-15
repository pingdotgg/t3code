import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import * as ProductsDatabase from "./ProductsDatabase.ts";
import * as ProductStore from "./ProductStore.ts";

const layer = ProductStore.layer.pipe(
  Layer.provide(ProductsDatabase.layerMemory),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "moorage-products-test-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

describe("ProductStore", () => {
  it.effect("refuses a repository another Product has, however it is written", () =>
    Effect.gen(function* () {
      const store = yield* ProductStore.ProductStore;
      const wayfarer = yield* store.addProduct({ name: "Wayfarer" });
      const lantern = yield* store.addProduct({ name: "Lantern" });
      yield* store.addProject({ product: wayfarer.slug, repository: "github.com/example/app" });
      const refused = yield* store
        .addProject({ product: lantern.slug, repository: "git@github.com:Example/App.git" })
        .pipe(Effect.flip);
      assert.strictEqual(
        refused.message,
        "The product Wayfarer already has this repository, as App.",
      );
      const sameName = yield* store.addProduct({ name: "wayfarer" }).pipe(Effect.flip);
      assert.deepInclude(sameName, { _tag: "MoorageProductRejectedError", reason: "name-taken" });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("never overwrites a change made meanwhile, and removes only the list's own rows", () =>
    Effect.gen(function* () {
      const store = yield* ProductStore.ProductStore;
      const product = yield* store.addProduct({ name: "Wayfarer" });
      const project = yield* store.addProject({
        product: product.slug,
        repository: "github.com/example/app",
      });
      yield* store.changeProject({ slug: project.slug, expectedRevision: 1, name: "Mine" });
      const stale = yield* store
        .changeProject({ slug: project.slug, expectedRevision: 1, name: "Theirs" })
        .pipe(Effect.flip);
      assert.strictEqual(stale._tag, "MoorageProductChangedError");
      assert.strictEqual((yield* store.list).products[0]!.projects[0]!.name, "Mine");

      const staleRemove = yield* store
        .removeProduct({ slug: product.slug, expectedRevision: 2 })
        .pipe(Effect.flip);
      assert.strictEqual(staleRemove._tag, "MoorageProductChangedError");
      yield* store.removeProduct({ slug: product.slug, expectedRevision: 1 });
      assert.deepStrictEqual((yield* store.list).products, []);
      // The repository is free again once its Project is gone.
      const again = yield* store.addProduct({ name: "Wayfarer" });
      yield* store.addProject({ product: again.slug, repository: "github.com/example/app" });
    }).pipe(Effect.provide(layer)),
  );
});
