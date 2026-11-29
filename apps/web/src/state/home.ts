import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { createHomeEnvironmentAtoms } from "@t3tools/client-runtime/state/home";
import {
  type EnvironmentId,
  type Home,
  type HomeId,
  homesOn,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import type { HomeFolders } from "../lib/homeFolder";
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

type HomeOffer = Pick<ServerConfig, "homeFolders"> & {
  readonly settings: { readonly homes: ReadonlyArray<Pick<Home, "threadId">> };
};

/**
 * Homes live where one is on: the primary if so, else the first environment that is.
 * With none on, where Home is offered, so it can be turned on. A desktop primary
 * always offers Home, so offering alone must not outrank a peer that runs it.
 */
export function resolveHomeEnvironmentId(
  primaryEnvironmentId: EnvironmentId | null,
  configs: ReadonlyMap<EnvironmentId, HomeOffer>,
): EnvironmentId | null {
  const primary = primaryEnvironmentId === null ? undefined : configs.get(primaryEnvironmentId);
  const isOn = (config: HomeOffer) => config.settings.homes.some((home) => home.threadId !== null);
  if (primary && isOn(primary)) return primaryEnvironmentId;
  for (const [environmentId, config] of configs) {
    if (isOn(config)) return environmentId;
  }
  if (primary?.homeFolders) return primaryEnvironmentId;
  for (const [environmentId, config] of configs) {
    if (config.homeFolders) return environmentId;
  }
  return null;
}

export const homeEnvironmentIdAtom = Atom.make((get) =>
  resolveHomeEnvironmentId(get(primaryEnvironmentIdAtom), get(environmentServerConfigsAtom)),
).pipe(Atom.withLabel("web-home-environment-id"));

let previousHomeFolders: HomeFolders = new Map();
/** Every environment's Home folders, not just the chosen Home environment's. */
export const homeFoldersAtom = Atom.make((get): HomeFolders => {
  const next = new Map<EnvironmentId, ReadonlyArray<string>>();
  for (const [environmentId, config] of get(environmentServerConfigsAtom)) {
    if (config.homeFolders) next.set(environmentId, Object.values(config.homeFolders));
  }
  if (
    next.size === previousHomeFolders.size &&
    [...next].every(([environmentId, folders]) => {
      const previous = previousHomeFolders.get(environmentId);
      return (
        previous !== undefined &&
        previous.length === folders.length &&
        folders.every((folder, index) => previous[index] === folder)
      );
    })
  ) {
    return previousHomeFolders;
  }
  previousHomeFolders = next;
  return next;
}).pipe(Atom.withLabel("web-home-folders"));

const homeServerConfigAtom = Atom.make((get): ServerConfig | null => {
  const environmentId = get(homeEnvironmentIdAtom);
  return environmentId === null
    ? null
    : (get(environmentServerConfigsAtom).get(environmentId) ?? null);
}).pipe(Atom.withLabel("web-home-server-config"));

const NO_HOMES: ReadonlyArray<Home> = [];

/** Every Home of the Home environment, on or off: the default Home and the groups. */
export const homesAtom = Atom.make(
  (get): ReadonlyArray<Home> => get(homeServerConfigAtom)?.settings.homes ?? NO_HOMES,
).pipe(Atom.withLabel("web-homes"));

let previousHomesOn: ReturnType<typeof homesOn> = [];
/**
 * The Homes that are on, the default Home first, then groups by name. Kept
 * stable across watch changes, which rewrite settings often, so the sidebar
 * partitions its threads again only when a Home row changes.
 */
export const homesOnAtom = Atom.make((get) => {
  const next = homesOn(get(homesAtom));
  const same =
    next.length === previousHomesOn.length &&
    next.every((home, index) => {
      const previous = previousHomesOn[index];
      return (
        previous !== undefined &&
        previous.id === home.id &&
        previous.name === home.name &&
        previous.threadId === home.threadId
      );
    });
  if (!same) previousHomesOn = next;
  return previousHomesOn;
}).pipe(Atom.withLabel("web-homes-on"));

/** The folder behind each Home of the Home environment. Null where Home cannot run. */
export const homeFolderByIdAtom = Atom.make(
  (get): Readonly<Record<HomeId, string>> | null => get(homeServerConfigAtom)?.homeFolders ?? null,
).pipe(Atom.withLabel("web-home-folder-by-id"));
