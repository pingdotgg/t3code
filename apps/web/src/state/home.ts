import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { createHomeEnvironmentAtoms } from "@t3tools/client-runtime/state/home";
import type { EnvironmentId, ServerConfig, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentServerConfigsAtom } from "./server";
import { environmentShell } from "./shell";

export const homeEnvironment = createHomeEnvironmentAtoms(connectionAtomRuntime);

let previousLiveEnvironmentIds: ReadonlySet<EnvironmentId> = new Set();
/** Environments whose thread list is live, so a thread missing from it is really gone. */
export const liveShellEnvironmentIdsAtom = Atom.make((get) => {
  const next = new Set<EnvironmentId>();
  for (const environmentId of enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))) {
    const shell = get(environmentShell.stateValueAtom(environmentId));
    if (shell.status === "live" && Option.isSome(shell.snapshot)) next.add(environmentId);
  }
  if (
    next.size === previousLiveEnvironmentIds.size &&
    [...next].every((environmentId) => previousLiveEnvironmentIds.has(environmentId))
  ) {
    return previousLiveEnvironmentIds;
  }
  previousLiveEnvironmentIds = next;
  return next;
}).pipe(Atom.withLabel("web-home-live-shell-environments"));

/** Home lives on the primary when it offers Home, else on the first environment that does. */
export function resolveHomeEnvironmentId(
  primaryEnvironmentId: EnvironmentId | null,
  configs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "homeWorkspaceRoot">>,
): EnvironmentId | null {
  if (primaryEnvironmentId !== null && configs.get(primaryEnvironmentId)?.homeWorkspaceRoot) {
    return primaryEnvironmentId;
  }
  for (const [environmentId, config] of configs) {
    if (config.homeWorkspaceRoot) return environmentId;
  }
  return null;
}

export const homeEnvironmentIdAtom = Atom.make((get) =>
  resolveHomeEnvironmentId(get(primaryEnvironmentIdAtom), get(environmentServerConfigsAtom)),
).pipe(Atom.withLabel("web-home-environment-id"));

const homeServerConfigAtom = Atom.make((get): ServerConfig | null => {
  const environmentId = get(homeEnvironmentIdAtom);
  return environmentId === null
    ? null
    : (get(environmentServerConfigsAtom).get(environmentId) ?? null);
}).pipe(Atom.withLabel("web-home-server-config"));

export const homeWorkspaceRootAtom = Atom.make(
  (get): string | null => get(homeServerConfigAtom)?.homeWorkspaceRoot ?? null,
).pipe(Atom.withLabel("web-home-workspace-root"));

/** Null while Home is off. */
export const homeThreadIdAtom = Atom.make(
  (get): ThreadId | null => get(homeServerConfigAtom)?.settings.home.threadId ?? null,
).pipe(Atom.withLabel("web-home-thread-id"));
