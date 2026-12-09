import {
  AVAILABLE_CONNECTION_STATE,
  connectionProjectionPhase,
} from "@t3tools/client-runtime/connection";
import {
  EMPTY_SHELL_STATE,
  createEnvironmentShellAtoms,
  createEnvironmentSnapshotAtom,
  createShellEnvironmentAtoms,
  scopeProject,
  type EnvironmentProject,
  type EnvironmentShellState,
  type EnvironmentShellStatus,
} from "@t3tools/client-runtime/state/shell";
import {
  type EnvironmentCatalogState,
  enabledEnvironmentIds,
} from "@t3tools/client-runtime/state/connections";
import {
  EnvironmentId,
  OrchestrationProjectShell,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

import { startTransition } from "react";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { isHostedStaticApp } from "../hostedPairing";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  readBootPrimaryEnvironmentId,
  readBootPrimaryEnvironmentLabel,
  readBootPrimaryShellSeed,
} from "./bootPrimaryShellSeed";

export { readBootPrimaryEnvironmentId, readBootPrimaryEnvironmentLabel };

const BOOT_PRIMARY_SHELL_STORAGE_KEY = "t3code:boot-shell-v1";
const BOOT_CLIENT_SETTINGS_STORAGE_KEY = "t3code:boot-client-settings-v1";
const CLIENT_SETTINGS_STORAGE_KEY = "t3code:client-settings:v1";
const EMPTY_SHELL_STATE_RESULT = AsyncResult.success(EMPTY_SHELL_STATE);
const EMPTY_BOOT_PROJECTS: ReadonlyArray<EnvironmentProject> = Object.freeze([]);
const BootPrimaryShellSchema = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: EnvironmentId,
  environmentLabel: Schema.optionalKey(Schema.String),
  projects: Schema.Array(OrchestrationProjectShell),
});
const encodeBootPrimaryShellJson = Schema.encodeSync(Schema.fromJsonString(BootPrimaryShellSchema));

let syncedBootPrimaryProjects: ReadonlyArray<EnvironmentProject> | undefined;
let lastSavedBootPrimaryShellJson: string | null | undefined;

function canUseBootPrimaryShellSeed(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.desktopBridge === "object" &&
    window.desktopBridge !== null &&
    typeof window.localStorage?.getItem === "function" &&
    !isHostedStaticApp() &&
    !isLocalEnvironmentDisabled()
  );
}

export function readBootPrimaryProjects(): ReadonlyArray<EnvironmentProject> {
  return syncedBootPrimaryProjects ?? readBootPrimaryShellSeed()?.projects ?? EMPTY_BOOT_PROJECTS;
}

export function syncBootPrimaryShellSeed(
  environmentId: EnvironmentId,
  projects: ReadonlyArray<OrchestrationProjectShell>,
): void {
  if (!canUseBootPrimaryShellSeed()) return;
  try {
    const existing = readBootPrimaryShellSeed();
    const environmentLabel =
      existing?.environmentId === environmentId ? existing.environmentLabel : null;
    if (projects.length === 0 && environmentLabel === null) {
      syncedBootPrimaryProjects = EMPTY_BOOT_PROJECTS;
      if (lastSavedBootPrimaryShellJson !== null) {
        lastSavedBootPrimaryShellJson = null;
        window.localStorage.removeItem(BOOT_PRIMARY_SHELL_STORAGE_KEY);
      }
      return;
    }
    const encoded = encodeBootPrimaryShellJson({
      version: 1,
      environmentId,
      ...(environmentLabel === null ? {} : { environmentLabel }),
      projects: [...projects],
    });
    if (encoded === lastSavedBootPrimaryShellJson) return;
    lastSavedBootPrimaryShellJson = encoded;
    syncedBootPrimaryProjects =
      projects.length === 0
        ? EMPTY_BOOT_PROJECTS
        : projects.map((project) => scopeProject(environmentId, project));
    window.localStorage.setItem(BOOT_PRIMARY_SHELL_STORAGE_KEY, encoded);
  } catch {
    // Best-effort boot acceleration cache; ignore storage quota or disabled storage errors.
  }
}

function isInitialBootDraftOrHomeLocation(): boolean {
  if (typeof window === "undefined") return false;
  const hash = window.location.hash;
  if (hash === "" || hash === "#" || hash === "#/" || hash.startsWith("#/?")) return true;
  return hash.startsWith("#/draft/");
}

function readOnboardingCompletedHintSync(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw =
      window.sessionStorage?.getItem(BOOT_CLIENT_SETTINGS_STORAGE_KEY) ??
      window.localStorage?.getItem(CLIENT_SETTINGS_STORAGE_KEY) ??
      null;
    if (raw === null) return false;
    const parsed: unknown = JSON.parse(raw);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "onboardingCompletedAt" in parsed &&
      typeof parsed.onboardingCompletedAt === "string" &&
      parsed.onboardingCompletedAt.length > 0
    );
  } catch {
    return false;
  }
}

function shouldDeferInitialShellHydration(): boolean {
  return (
    canUseBootPrimaryShellSeed() &&
    readOnboardingCompletedHintSync() &&
    isInitialBootDraftOrHomeLocation() &&
    (readBootPrimaryShellSeed()?.snapshot ?? null) !== null
  );
}

let bootShellHydrationReleased =
  !shouldDeferInitialShellHydration() ||
  typeof window === "undefined" ||
  typeof window.requestAnimationFrame !== "function";
let bootShellHydrationCleanup: (() => void) | null = null;

const bootShellHydrationReadyAtom = Atom.make(bootShellHydrationReleased).pipe(
  Atom.withLabel("web-boot-shell-hydration-ready"),
);

/** Releases deferred boot shell hydration early on navigation or sidebar interaction. */
export function releaseBootShellHydration(): void {
  if (bootShellHydrationReleased) return;
  bootShellHydrationReleased = true;
  bootShellHydrationCleanup?.();
  bootShellHydrationCleanup = null;
  startTransition(() => {
    appAtomRegistry.set(bootShellHydrationReadyAtom, true);
  });
}

if (!bootShellHydrationReleased && typeof window !== "undefined") {
  let frameId: number | null = null;
  const onPointerDown = (event: PointerEvent) => {
    if (event.target instanceof Element && event.target.closest("[data-app-sidebar]") !== null) {
      releaseBootShellHydration();
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      releaseBootShellHydration();
    }
  };
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("keydown", onKeyDown, true);
  frameId = window.requestAnimationFrame(() => {
    frameId = null;
    releaseBootShellHydration();
  });
  bootShellHydrationCleanup = () => {
    if (frameId !== null) window.cancelAnimationFrame(frameId);
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKeyDown, true);
  };
}

export const shellEnvironment = createShellEnvironmentAtoms(connectionAtomRuntime);
const rawEnvironmentShell = createEnvironmentShellAtoms(connectionAtomRuntime);
const gatedEnvironmentShellStateAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(bootShellHydrationReadyAtom)
      ? get(rawEnvironmentShell.stateAtom(environmentId))
      : EMPTY_SHELL_STATE_RESULT,
  ).pipe(Atom.withLabel(`web-environment-shell-state:${environmentId}`)),
);
const gatedEnvironmentShellStateValueAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    AsyncResult.getOrElse(
      get(gatedEnvironmentShellStateAtom(environmentId)),
      () => EMPTY_SHELL_STATE,
    ),
  ).pipe(Atom.withLabel(`web-environment-shell-state-value:${environmentId}`)),
);
export const environmentShell = {
  stateAtom: gatedEnvironmentShellStateAtom,
  stateValueAtom: gatedEnvironmentShellStateValueAtom,
  commandHistoryAtom: Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(gatedEnvironmentShellStateValueAtom(environmentId)).commandHistory).pipe(
      Atom.withLabel(`web-environment-shell-command-history:${environmentId}`),
    ),
  ),
  statusAtom: Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(gatedEnvironmentShellStateValueAtom(environmentId)).status).pipe(
      Atom.withLabel(`web-environment-shell-status:${environmentId}`),
    ),
  ),
  hasSnapshotAtom: Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      Option.isSome(get(gatedEnvironmentShellStateValueAtom(environmentId)).snapshot),
    ).pipe(Atom.withLabel(`web-environment-shell-has-snapshot:${environmentId}`)),
  ),
};
const baseEnvironmentSnapshotAtom = createEnvironmentSnapshotAtom(environmentShell.stateAtom);
export const environmentSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): OrchestrationV2ShellSnapshot | null => {
    const live = get(baseEnvironmentSnapshotAtom(environmentId));
    if (live !== null) return live;
    const seed = readBootPrimaryShellSeed();
    if (seed === null || seed.snapshot === null || seed.environmentId !== environmentId)
      return null;
    return get(environmentShell.statusAtom(environmentId)) === "live" ? null : seed.snapshot;
  }).pipe(Atom.withLabel(`web-environment-snapshot:${environmentId}`)),
);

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
  if (!get(bootShellHydrationReadyAtom)) {
    return false;
  }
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
