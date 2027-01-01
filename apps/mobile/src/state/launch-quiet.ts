import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";

import { whenLaunchQuiet } from "../lib/launchSettled";

/** Succeeds when `whenLaunchQuiet` resolves, for subscriptions a component mounts. */
export const launchQuietAtom = Atom.make(Effect.promise(whenLaunchQuiet)).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:launch-quiet"),
);
