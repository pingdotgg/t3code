import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import type { ServerConfig } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";

const NO_INITIAL_CONFIG = Atom.make<ServerConfig | null>(null);

/**
 * Each environment's live server config: providers, their models and the shared settings
 * (favorites). Full model catalogs arrive with the config, so the picker needs no fetches.
 */
export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: () => NO_INITIAL_CONFIG,
});
