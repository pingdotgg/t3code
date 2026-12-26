import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Effect from "effect/Effect";

/**
 * Loads the page again. Clerk caches a failed script load for the life of the page and never
 * retries, so a T3 Connect sign-in that did not load recovers only this way.
 */
export class ReloadPage extends Command.Service<ReloadPage>()("t3/ReloadPage", {
  args: {},
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.sync(() => {
        globalThis.location?.reload();
        return Component.noop;
      }),
    ),
  );
}
