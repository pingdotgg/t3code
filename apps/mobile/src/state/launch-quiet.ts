import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";

import { whenLaunchQuietOnScreen } from "../lib/launchSettled";

/** Succeeds when `whenLaunchQuietOnScreen` resolves. */
export const launchQuietAtom = Atom.make(Effect.promise(whenLaunchQuietOnScreen)).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:launch-quiet"),
);
