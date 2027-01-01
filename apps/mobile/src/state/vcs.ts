import {
  createVcsActionManager,
  createVcsEnvironmentAtoms,
} from "@t3tools/client-runtime/state/vcs";

import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "../connection/runtime";
import { whenLaunchQuiet } from "../lib/launchSettled";

export const vcsEnvironment = createVcsEnvironmentAtoms(connectionAtomRuntime, {
  // Home reads the refs of every project that has a draft.
  beforeCachedRefresh: Effect.promise(whenLaunchQuiet),
});
export const vcsActionManager = createVcsActionManager(connectionAtomRuntime);
