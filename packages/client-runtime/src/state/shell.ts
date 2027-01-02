import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import * as EnvironmentShells from "./environmentShells.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./environmentShells.ts";
import { groupUpdates } from "./groupedUpdates.ts";

export interface EnvironmentShellSummary {
  readonly hasSnapshot: boolean;
  readonly hasSynchronizingShell: boolean;
  readonly firstError: string | null;
}

const EMPTY_ENVIRONMENT_SHELL_SUMMARY: EnvironmentShellSummary = Object.freeze({
  hasSnapshot: false,
  hasSynchronizingShell: false,
  firstError: null,
});

const EMPTY_SERVER_CONFIGS: ReadonlyMap<EnvironmentId, ServerConfig> = new Map();

function shellSummariesEqual(
  left: EnvironmentShellSummary,
  right: EnvironmentShellSummary,
): boolean {
  return (
    left.hasSnapshot === right.hasSnapshot &&
    left.hasSynchronizingShell === right.hasSynchronizingShell &&
    left.firstError === right.firstError
  );
}

function mapsEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [key, value] of left) {
    if (right.get(key) !== value) {
      return false;
    }
  }
  return true;
}

/** Whether an environment without projects may still send them soon. */
function environmentProjectsPending(connection: SupervisorConnectionState): boolean {
  switch (connection.phase) {
    // An enabled environment only reads as available until its supervisor publishes.
    case "available":
    case "connected":
      return true;
    // It gets three attempts. Past those it counts as off, so later retries do not flip the answer.
    case "connecting":
      return connection.attempt <= 3;
    case "backoff":
      return connection.attempt <= 2;
    case "offline":
    case "blocked":
      return false;
  }
}

/** Whether every enabled environment has its projects, live or cached, or is off. */
export function createEnvironmentProjectsKnownAtom<E>(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly stateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
}) {
  return Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    if (!catalog.isReady) return false;
    for (const environmentId of enabledEnvironmentIds(catalog)) {
      if (Option.isSome(get(input.shellStateValueAtom(environmentId)).snapshot)) continue;
      const connection = AsyncResult.getOrElse(
        get(input.stateAtom(environmentId)),
        () => AVAILABLE_CONNECTION_STATE,
      );
      if (environmentProjectsPending(connection)) return false;
    }
    return true;
  }).pipe(Atom.withLabel("environment-projects-known"));
}

export function createEnvironmentShellSummaryAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  /** `createWorkspaceConnectionAtoms`'s machines that the workspace does not wait for. */
  readonly leftOutEnvironmentIdsAtom: Atom.Atom<ReadonlySet<EnvironmentId>>;
}) {
  let previousSummary = EMPTY_ENVIRONMENT_SHELL_SUMMARY;
  return Atom.make((get) => {
    let hasSnapshot = false;
    let hasSynchronizingShell = false;
    let firstError: string | null = null;

    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const state = get(input.shellStateValueAtom(environmentId));
      // Each retry leaves the shell synchronizing. A machine the workspace leaves out is not
      // waited for; its cached rows still count.
      if (!get(input.leftOutEnvironmentIdsAtom).has(environmentId)) {
        hasSynchronizingShell ||= state.status === "synchronizing";
        if (firstError === null) {
          firstError = Option.getOrNull(state.error)?.message ?? null;
        }
      }
      if (Option.isNone(state.snapshot)) {
        continue;
      }
      hasSnapshot = true;
    }

    const next: EnvironmentShellSummary = {
      hasSnapshot,
      hasSynchronizingShell,
      firstError,
    };
    if (shellSummariesEqual(previousSummary, next)) {
      return previousSummary;
    }
    previousSummary = next;
    return previousSummary;
  }).pipe(Atom.withLabel("environment-shell-summary"));
}

export function createEnvironmentServerConfigsAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  let previousServerConfigs = EMPTY_SERVER_CONFIGS;
  return Atom.make((get) => {
    const next = new Map<EnvironmentId, ServerConfig>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const config = get(input.serverConfigValueAtom(environmentId));
      if (config !== null) {
        next.set(environmentId, config);
      }
    }
    if (mapsEqual(previousServerConfigs, next)) {
      return previousServerConfigs;
    }
    previousServerConfigs = next;
    return previousServerConfigs;
  }).pipe(Atom.withLabel("environment-server-configs"));
}

/** Whether an environment's cached shell is read, and whether any of its threads has tags. */
export type CachedRows = "unread" | "read" | "tagged";

/** True once `readAtom` is for every enabled environment. */
export function createEnvironmentCachesReadAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly readAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}) {
  return Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    if (!catalog.isReady) return false;
    // Reads every environment, so each one loads its cache now and not after the one before it.
    let allRead = true;
    for (const environmentId of enabledEnvironmentIds(catalog)) {
      if (!get(input.readAtom(environmentId))) allRead = false;
    }
    return allRead;
  }).pipe(Atom.withLabel("environment-caches-read"));
}

/**
 * True once a launch has read what its first list shows: every enabled environment's rows, and the
 * config of one with tagged rows, which can hide them. The other configs do not hold up the list:
 * decoding them takes as long as the rows themselves.
 */
export function createFirstListReadAtom(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly cachedRowsAtom: (environmentId: EnvironmentId) => Atom.Atom<CachedRows>;
  readonly configCacheReadAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}) {
  return createEnvironmentCachesReadAtom({
    catalogValueAtom: input.catalogValueAtom,
    readAtom: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) => {
        const rows = get(input.cachedRowsAtom(environmentId));
        return rows === "tagged"
          ? get(input.configCacheReadAtom(environmentId))
          : rows !== "unread";
      }),
    ),
  });
}

/**
 * Every shell push replaces the state, so views that gate on load progress read these
 * primitives instead and stay put while threads stream.
 */
function createEnvironmentShellProgressAtoms(
  stateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>,
) {
  return {
    statusAtom: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) => get(stateValueAtom(environmentId)).status).pipe(
        Atom.withLabel(`environment-shell-status:${environmentId}`),
      ),
    ),
    hasSnapshotAtom: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) => Option.isSome(get(stateValueAtom(environmentId)).snapshot)).pipe(
        Atom.withLabel(`environment-shell-has-snapshot:${environmentId}`),
      ),
    ),
  };
}

/**
 * Shows `placeholders`' state until the environment's own shell is read, then never again: a later
 * empty state is a removed environment. The map gives up each entry once it has been replaced.
 */
const withPlaceholder = <E>(
  live: Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, E>>,
  placeholders: Atom.Atom<Map<EnvironmentId, EnvironmentShellState>>,
  environmentId: EnvironmentId,
) =>
  Atom.readable(
    (get): AsyncResult.AsyncResult<EnvironmentShellState, E> => {
      const result = get(live);
      const states = get(placeholders);
      const unread =
        !AsyncResult.isFailure(result) &&
        AsyncResult.getOrElse(result, () => EMPTY_SHELL_STATE) === EMPTY_SHELL_STATE;
      if (!unread) states.delete(environmentId);
      const placeholder = states.get(environmentId);
      return placeholder === undefined ? result : AsyncResult.success(placeholder);
    },
    (refresh) => refresh(live),
  );

/**
 * `placeholders` holds states to show before the environments' own shells are read. With
 * `hostAnsweredAtom`, fresh rows do not wait for a machine that is switched off (see `groupUpdates`).
 */
export function createEnvironmentShellAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentShells.EnvironmentShells | R, E>,
  {
    placeholders,
    hostAnsweredAtom,
  }: {
    readonly placeholders?: Atom.Atom<Map<EnvironmentId, EnvironmentShellState>>;
    readonly hostAnsweredAtom?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  } = {},
) {
  const stateOf = (result: AsyncResult.AsyncResult<EnvironmentShellState, unknown>) =>
    AsyncResult.getOrElse(result, () => EMPTY_SHELL_STATE);
  const sourceAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      Stream.unwrap(
        Effect.map(EnvironmentShells.EnvironmentShells, (shells) => shells.changes(environmentId)),
      ),
      {
        initialValue: EMPTY_SHELL_STATE,
      },
    ),
  );
  const stateAtom = Atom.family((environmentId: EnvironmentId) => {
    const live = groupUpdates(sourceAtom(environmentId), {
      upToDate: (result) => stateOf(result).status === "live",
      behind: Atom.make(
        (get) =>
          stateOf(get(sourceAtom(environmentId))).status === "synchronizing" &&
          (hostAnsweredAtom === undefined || get(hostAnsweredAtom(environmentId))),
      ),
    });
    return placeholders === undefined ? live : withPlaceholder(live, placeholders, environmentId);
  });

  const stateValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => stateOf(get(stateAtom(environmentId)))).pipe(
      Atom.withLabel(`environment-shell-state-value:${environmentId}`),
    ),
  );

  const { statusAtom, hasSnapshotAtom } = createEnvironmentShellProgressAtoms(stateValueAtom);

  return {
    stateAtom,
    stateValueAtom,
    /** Follows the shell itself, which `stateAtom` can show later (see `groupUpdates`). */
    cachedRowsAtom: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get): CachedRows => {
        const state = stateOf(get(sourceAtom(environmentId)));
        // A placeholder comes with the settings that hide its tagged rows.
        if (placeholders !== undefined && get(placeholders).has(environmentId)) return "read";
        if (state === EMPTY_SHELL_STATE) return "unread";
        const threads = Option.getOrUndefined(state.snapshot)?.threads ?? [];
        return threads.some((thread) => (thread.tags?.length ?? 0) > 0) ? "tagged" : "read";
      }).pipe(Atom.withLabel(`environment-shell-cached-rows:${environmentId}`)),
    ),
    commandHistoryAtom: Atom.family((id: EnvironmentId) =>
      Atom.make((get) => get(stateValueAtom(id)).commandHistory),
    ),
    statusAtom,
    hasSnapshotAtom,
  };
}

export {
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentShellStatus,
  type ShellCommandReceipt,
  shellSnapshotSequence,
  ShellSyncError,
} from "./environmentShells.ts";
export * as EnvironmentShells from "./environmentShells.ts";
export * from "./models.ts";
export * from "./shellCommands.ts";
export * from "./shellReducer.ts";
export * from "./shellPullRequests.ts";
export * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
export * from "./snapshots.ts";
export * from "./steadyShells.ts";
