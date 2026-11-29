import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";
import * as LazyResource from "./LazyResource.ts";

/** Keep the private router and its resources alive until the server shuts down. */
export const layer = <A, E, R, EL, RL>(
  paths: ReadonlyArray<HttpRouter.PathInput>,
  load: Effect.Effect<Layer.Layer<A, E, R>, EL, RL>,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const resource = yield* LazyResource.make(
        Effect.flatMap(load, (routes) =>
          HttpRouter.toHttpEffect(routes.pipe(Layer.provideMerge(Layer.fresh(HttpRouter.layer)))),
        ),
      );
      const router = yield* HttpRouter.HttpRouter;
      for (const path of paths) {
        yield* router.add("*", path, Effect.flatten(resource.get));
      }
    }),
  );
