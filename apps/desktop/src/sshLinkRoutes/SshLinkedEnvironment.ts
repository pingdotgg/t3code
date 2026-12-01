import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as SshLinkRoutes from "./SshLinkRoutes.ts";

const decorate = Effect.gen(function* () {
  const inner = yield* DesktopSshEnvironment.DesktopSshEnvironment;
  const routes = yield* SshLinkRoutes.SshLinkRoutes;

  return DesktopSshEnvironment.DesktopSshEnvironment.of({
    ...inner,
    // Route work is forked by `ensure`, so it never delays or fails a connect.
    ensureEnvironment: Effect.fn("SshLinkedEnvironment.ensureEnvironment")(
      function* (target, options) {
        const bootstrap = yield* inner.ensureEnvironment(target, options);
        yield* routes.ensure(bootstrap);
        return bootstrap;
      },
    ),
    disconnectEnvironment: Effect.fn("SshLinkedEnvironment.disconnectEnvironment")(
      function* (target) {
        yield* inner.disconnectEnvironment(target);
      },
      (effect, target) => Effect.ensuring(effect, routes.stop(target)),
    ),
    revalidateTunnels: inner.revalidateTunnels.pipe(
      Effect.andThen(routes.revalidate),
      Effect.withSpan("SshLinkedEnvironment.revalidateTunnels"),
    ),
    closeAllTunnels: inner.closeAllTunnels.pipe(
      Effect.ensuring(routes.stopAll),
      Effect.withSpan("SshLinkedEnvironment.closeAllTunnels"),
    ),
  });
});

export const layerDecorated = Layer.effect(
  DesktopSshEnvironment.DesktopSshEnvironment,
  decorate,
).pipe(Layer.provideMerge(SshLinkRoutes.layer));
