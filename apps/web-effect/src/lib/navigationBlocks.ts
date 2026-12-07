import { Command } from "effect/ui";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";

/**
 * apps/web's onNavigationBlocked: counts the navigations an unsaved-changes prompt kept the
 * user from, so what waited on one of them (a sidebar file drop) knows it is not coming.
 */
export const declinedNavigations = Atom.make(0).pipe(Atom.keepAlive);

/** The user answered an unsaved-changes prompt with Stay. */
export class DeclineNavigation extends Command.Service<DeclineNavigation>()(
  "t3/DeclineNavigation",
  { args: {} },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AtomRegistry.AtomRegistry,
      (registry) => () => Effect.sync(() => registry.update(declinedNavigations, (n) => n + 1)),
    ),
  );
}
