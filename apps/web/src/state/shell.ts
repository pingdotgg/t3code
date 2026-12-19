import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  connectionProjectionPhase,
} from "@t3tools/client-runtime/connection";
import { Persistence } from "@t3tools/client-runtime/platform";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  EMPTY_SHELL_STATE,
  createEnvironmentShellAtoms,
  createShellEnvironmentAtoms,
  type EnvironmentShellState,
  type EnvironmentShellStatus,
} from "@t3tools/client-runtime/state/shell";
import {
  type EnvironmentCatalogState,
  enabledEnvironmentIds,
} from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { readRememberedPrimaryForCurrentOrigin } from "../connection/platform";
import { connectionAtomRuntime } from "../connection/runtime";
import { isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const shellEnvironment = createShellEnvironmentAtoms(connectionAtomRuntime);
export const environmentShell = createEnvironmentShellAtoms(connectionAtomRuntime);

const NO_SHELL_STATUS_ATOM = Atom.make<EnvironmentShellStatus | null>(null).pipe(
  Atom.withLabel("web-environment-shell-status:none"),
);
const NO_SHELL_SNAPSHOT_ATOM = Atom.make(false).pipe(
  Atom.withLabel("web-environment-shell-has-snapshot:none"),
);

export function useEnvironmentShellStatus(
  environmentId: EnvironmentId | null,
): EnvironmentShellStatus | null {
  return useAtomValue(
    environmentId === null ? NO_SHELL_STATUS_ATOM : environmentShell.statusAtom(environmentId),
  );
}

const clearEnvironmentCacheCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "web.clearEnvironmentCache",
  execute: (environmentId: EnvironmentId) =>
    Effect.flatMap(Persistence.EnvironmentCacheStore, (cache) =>
      cache.clear(environmentId).pipe(Effect.ignore),
    ),
});
export async function clearEnvironmentCache(environmentId: EnvironmentId): Promise<void> {
  await runAtomCommand(appAtomRegistry, clearEnvironmentCacheCommand, environmentId, {
    reportFailure: false,
  });
}

// Read-only cached shell for the remembered primary (never registered in EnvironmentRegistry, so a
// changed server id cannot wipe cache or drafts).
const initialRememberedPrimary = readRememberedPrimaryForCurrentOrigin();
export const rememberedPrimaryAtom = Atom.make(initialRememberedPrimary);
const rememberedPrimaryLoadAtom = initialRememberedPrimary
  ? connectionAtomRuntime.atom(
      Effect.flatMap(Persistence.EnvironmentCacheStore, (cache) =>
        cache
          .loadShell(initialRememberedPrimary.environmentId)
          .pipe(Effect.orElseSucceed(() => Option.none())),
      ),
    )
  : null;

const rememberedPrimaryShellAtom = Atom.make((get): EnvironmentShellState => {
  if (get(rememberedPrimaryAtom) === null || rememberedPrimaryLoadAtom === null) {
    return EMPTY_SHELL_STATE;
  }
  const loaded = AsyncResult.value(get(rememberedPrimaryLoadAtom));
  if (Option.isNone(loaded) || Option.isNone(loaded.value)) return EMPTY_SHELL_STATE;
  const { origin: _origin, ...snapshot } = loaded.value.value;
  return { ...EMPTY_SHELL_STATE, status: "cached", snapshot: Option.some(snapshot) };
});

export const displayCatalogValueAtom = Atom.make((get): EnvironmentCatalogState => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const remembered = get(rememberedPrimaryAtom);
  if (
    remembered === null ||
    catalogHasExpectedPrimary(catalog, true) ||
    Option.isNone(get(rememberedPrimaryShellAtom).snapshot)
  ) {
    return catalog;
  }
  const entries = new Map(catalog.entries);
  entries.set(remembered.environmentId, {
    target: new PrimaryConnectionTarget({
      environmentId: remembered.environmentId,
      label: remembered.label,
      httpBaseUrl: remembered.target.httpBaseUrl,
      wsBaseUrl: remembered.target.wsBaseUrl,
    }),
    profile: Option.none(),
    enabled: true,
  });
  return { ...catalog, entries };
});

export const displayShellStateValueAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): EnvironmentShellState => {
    const catalog = get(environmentCatalog.catalogValueAtom);
    const remembered = get(rememberedPrimaryAtom);
    return remembered?.environmentId === environmentId &&
      !catalog.entries.has(environmentId) &&
      !catalogHasExpectedPrimary(catalog, true)
      ? get(rememberedPrimaryShellAtom)
      : get(environmentShell.stateValueAtom(environmentId));
  }),
);

export const environmentSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => Option.getOrNull(get(displayShellStateValueAtom(environmentId)).snapshot)),
);

const initialConnectionDialsIssuedAtom = Atom.make((get) => {
  if (AsyncResult.isFailure(get(environmentCatalog.catalogAtom))) return true;
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return false;
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    if (catalog.entries.get(environmentId)?.unsupportedReason !== undefined) continue;
    const state = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(environmentId)),
      () => AVAILABLE_CONNECTION_STATE,
    );
    if (state.phase === "available") return false;
  }
  return true;
});

/** Yields until connection storage loads and enabled supervisors leave `available` (no network wait). */
export function waitForInitialConnectionDials(): Promise<void> {
  if (typeof indexedDB === "undefined" || appAtomRegistry.get(initialConnectionDialsIssuedAtom)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let done = false;
    const unsubscribe = appAtomRegistry.subscribe(
      initialConnectionDialsIssuedAtom,
      (issued) => {
        if (!issued || done) return;
        done = true;
        unsubscribe();
        window.setTimeout(resolve, 0);
      },
      { immediate: true },
    );
  });
}

export function useEnvironmentShellHasSnapshot(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? NO_SHELL_SNAPSHOT_ATOM
      : environmentShell.hasSnapshotAtom(environmentId),
  );
}

let previousLiveEnvironmentIds: ReadonlySet<EnvironmentId> = new Set();
/** Environments whose threads reflect the server now, not a cache or a resync in flight. */
export const liveShellEnvironmentIdsAtom = Atom.make((get) => {
  const next = new Set<EnvironmentId>();
  for (const environmentId of enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))) {
    if (get(environmentShell.statusAtom(environmentId)) === "live") next.add(environmentId);
  }
  if (
    next.size === previousLiveEnvironmentIds.size &&
    [...next].every((environmentId) => previousLiveEnvironmentIds.has(environmentId))
  ) {
    return previousLiveEnvironmentIds;
  }
  previousLiveEnvironmentIds = next;
  return next;
}).pipe(Atom.withLabel("web-live-shell-environment-ids"));

export const allEnvironmentShellsBootstrappedAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady || !catalogHasExpectedPrimary(catalog, expectsPrimaryEnvironment())) {
    return false;
  }
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    if (Option.isSome(get(environmentShell.stateValueAtom(environmentId)).snapshot)) {
      continue;
    }
    const connection = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(environmentId)),
      () => AVAILABLE_CONNECTION_STATE,
    );
    // An enabled environment only reads as available until its supervisor publishes.
    if (
      connection.phase === "available" ||
      connectionProjectionPhase(connection) !== "disconnected"
    ) {
      return false;
    }
    if (connection.phase === "backoff" && connection.desired && connection.attempt <= 2) {
      return false;
    }
  }
  return true;
}).pipe(Atom.withLabel("web-all-environment-shells-bootstrapped"));

// Catalog can precede primary discovery; an empty or incomplete catalog cannot prove absence.
function catalogIsComplete(
  catalog: EnvironmentCatalogState,
  requiresPrimaryEnvironment: boolean,
): boolean {
  if (!catalog.isReady || catalog.entries.size === 0) return false;
  return catalogHasExpectedPrimary(catalog, requiresPrimaryEnvironment);
}

function catalogHasExpectedPrimary(
  catalog: EnvironmentCatalogState,
  requiresPrimaryEnvironment: boolean,
): boolean {
  return (
    !requiresPrimaryEnvironment ||
    Array.from(catalog.entries.values()).some(
      (entry) => entry.target._tag === "PrimaryConnectionTarget",
    )
  );
}

export function createAllEnvironmentProjectSnapshotsReadyAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  readonly requiresPrimaryEnvironment: boolean;
}) {
  return Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    if (!catalogIsComplete(catalog, input.requiresPrimaryEnvironment)) return false;
    for (const environmentId of enabledEnvironmentIds(catalog)) {
      const shell = get(input.shellStateValueAtom(environmentId));
      if (shell.status !== "live" || Option.isNone(shell.snapshot)) return false;
    }
    return true;
  }).pipe(Atom.withLabel("web-all-environment-project-snapshots-ready"));
}

export const allEnvironmentProjectSnapshotsReadyAtom =
  createAllEnvironmentProjectSnapshotsReadyAtom({
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    shellStateValueAtom: environmentShell.stateValueAtom,
    requiresPrimaryEnvironment: expectsPrimaryEnvironment(),
  });

/** Hosted clients and desktops with the local environment disabled never discover a primary. */
export function expectsPrimaryEnvironment(): boolean {
  return !isHostedStaticApp() && !isLocalEnvironmentDisabled();
}

export const allReachableShellsLiveAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalogIsComplete(catalog, expectsPrimaryEnvironment())) return false;
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    const shell = get(environmentShell.stateValueAtom(environmentId));
    if (shell.status === "live" && Option.isSome(shell.snapshot)) continue;
    const state = AsyncResult.value(get(environmentCatalog.stateAtom(environmentId)));
    if (Option.isNone(state)) return false;
    const connection = state.value;
    const settledOffline =
      connection.phase === "offline" ||
      connection.phase === "blocked" ||
      (connection.phase === "backoff" && connection.attempt > 2);
    if (!settledOffline) return false;
  }
  return true;
}).pipe(Atom.withLabel("web-all-reachable-shells-live"));
