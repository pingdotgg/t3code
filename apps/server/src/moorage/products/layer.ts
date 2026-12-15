import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { keepsProducts } from "./home.ts";
import * as ProductsDatabase from "./ProductsDatabase.ts";
import * as ProductStore from "./ProductStore.ts";

/**
 * The Products part, apart from the rest of Moorage Next's storage: when its database does not
 * open, the server starts without it and its calls say why, and the other way round.
 */
export const layer = Layer.unwrap(
  Effect.map(keepsProducts, (keeps) =>
    keeps ? ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layer)) : Layer.empty,
  ),
).pipe(
  Layer.catchCause((cause) =>
    Layer.effectDiscard(
      Effect.logError(
        "The Products storage did not open, so Products are off until the next start",
        {
          cause,
        },
      ),
    ),
  ),
);
