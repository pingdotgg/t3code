import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { createHomeEnvironmentAtoms } from "@t3tools/client-runtime/state/home";
import type { EnvironmentId, ServerConfig, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import type { HomeWorkspaceRoots } from "../lib/homeFolder";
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

type HomeOffer = Pick<ServerConfig, "homeWorkspaceRoot"> & {
  readonly settings: { readonly home: Pick<ServerConfig["settings"]["home"], "threadId"> };
};

/**
 * Home lives where it is on: the primary if so, else the first environment that is.
 * With none on, where Home is offered, so it can be turned on. A desktop primary
 * always offers Home, so offering alone must not outrank a peer that runs it.
 */
export function resolveHomeEnvironmentId(
  primaryEnvironmentId: EnvironmentId | null,
  configs: ReadonlyMap<EnvironmentId, HomeOffer>,
): EnvironmentId | null {
  const primary = primaryEnvironmentId === null ? undefined : configs.get(primaryEnvironmentId);
  const isOn = (config: HomeOffer) => config.settings.home.threadId !== null;
  if (primary && isOn(primary)) return primaryEnvironmentId;
  for (const [environmentId, config] of configs) {
    if (isOn(config)) return environmentId;
  }
  if (primary?.homeWorkspaceRoot) return primaryEnvironmentId;
  for (const [environmentId, config] of configs) {
    if (config.homeWorkspaceRoot) return environmentId;
  }
  return null;
}

export const homeEnvironmentIdAtom = Atom.make((get) =>
  resolveHomeEnvironmentId(get(primaryEnvironmentIdAtom), get(environmentServerConfigsAtom)),
).pipe(Atom.withLabel("web-home-environment-id"));

let previousHomeWorkspaceRoots: HomeWorkspaceRoots = new Map();
/** Every environment's Home folder, not just the chosen Home environment's. */
export const homeWorkspaceRootsAtom = Atom.make((get): HomeWorkspaceRoots => {
  const next = new Map<EnvironmentId, string>();
  for (const [environmentId, config] of get(environmentServerConfigsAtom)) {
    if (config.homeWorkspaceRoot) next.set(environmentId, config.homeWorkspaceRoot);
  }
  if (
    next.size === previousHomeWorkspaceRoots.size &&
    [...next].every(
      ([environmentId, root]) => previousHomeWorkspaceRoots.get(environmentId) === root,
    )
  ) {
    return previousHomeWorkspaceRoots;
  }
  previousHomeWorkspaceRoots = next;
  return next;
}).pipe(Atom.withLabel("web-home-workspace-roots"));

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
