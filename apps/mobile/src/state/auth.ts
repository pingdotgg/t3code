import { createAuthEnvironmentAtoms } from "@t3tools/client-runtime/state/auth";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "../connection/runtime";
import { whenLaunchQuietOnScreen } from "../lib/launchSettled";

export const authEnvironment = createAuthEnvironmentAtoms(connectionAtomRuntime, {
  // Each host answers with its whole list of sessions. After a launch, a resume or a network
  // change they all connect at once, and the thread lists come first.
  beforeWatchedAccess: Effect.all(
    [Effect.promise(whenLaunchQuietOnScreen), Effect.sleep("2 seconds")],
    { concurrency: "unbounded", discard: true },
  ),
});
