import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";
import type { createEnvironmentSessionAtoms } from "./session.ts";

export interface WrappedAtomOptions {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly sessionStateAtom: ReturnType<typeof createEnvironmentSessionAtoms>["sessionStateAtom"];
  readonly server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "configValueAtom" | "usageSummary" | "wrappedHistory"
  >;
}

type SessionState = Atom.Type<ReturnType<WrappedAtomOptions["sessionStateAtom"]>>;

export const canReadWrapped = (session: Extract<SessionState, { readonly _tag: "Success" }>) =>
  sessionGrantsScope(session.value, AuthDiagnosticsReadScope) &&
  sessionGrantsScope(session.value, AuthOrchestrationReadScope);

const PRELOAD_DELAY = "3 seconds";

/**
 * Reads and saves the year of every connected machine soon after the app opens, so Wrapped starts
 * without a wait. Reading an older server's threads is a large download, so phones leave it to the
 * start page, and so does everyone after one failed read. Returns its cleanup.
 */
export function preloadWrapped(
  registry: AtomRegistry.AtomRegistry,
  options: WrappedAtomOptions & { readonly olderServers: boolean },
): () => void {
  const delayAtom = Atom.make(Effect.sleep(PRELOAD_DELAY));
  const settled = new Set<EnvironmentId>();
  const preloadAtom = Atom.make((get) => {
    if (get(delayAtom)._tag !== "Success") return;
    for (const [environmentId, { connection, serverConfig }] of get(options.presentationsAtom)) {
      if (settled.has(environmentId) || connection.phase !== "connected" || !serverConfig) continue;
      if (!options.olderServers && !serverConfig.environment.capabilities.wrappedHistory) continue;
      const session = get(options.sessionStateAtom(environmentId));
      if (session._tag !== "Success" || !canReadWrapped(session)) continue;
      const result = get(options.server.wrappedHistory({ environmentId, input: {} }));
      if (result._tag !== "Initial" && !result.waiting) settled.add(environmentId);
    }
  });
  return registry.mount(preloadAtom);
}
