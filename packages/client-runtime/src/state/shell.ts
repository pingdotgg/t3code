import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import * as EnvironmentShells from "./environmentShells.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./environmentShells.ts";
import { createAtomCommandScheduler, createRuntimeCommand } from "./runtime.ts";
import type { LocalShellThreadMutation } from "./shellReducer.ts";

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

export function createEnvironmentShellAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentShells.EnvironmentShells | R, E>,
) {
  const stateAtom = Atom.family((environmentId: EnvironmentId) =>
    runtime.atom(
      Stream.unwrap(
        Effect.map(EnvironmentShells.EnvironmentShells, (shells) => shells.changes(environmentId)),
      ),
      {
        initialValue: EMPTY_SHELL_STATE,
      },
    ),
  );

  const stateValueAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      AsyncResult.getOrElse(get(stateAtom(environmentId)), () => EMPTY_SHELL_STATE),
    ).pipe(Atom.withLabel(`environment-shell-state-value:${environmentId}`)),
  );

  const { statusAtom, hasSnapshotAtom } = createEnvironmentShellProgressAtoms(stateValueAtom);

  const localMutationScheduler = createAtomCommandScheduler();
  const makeLocalThreadCommand = (
    label: string,
    buildMutation: (threadId: ThreadId, now: DateTime.Utc) => LocalShellThreadMutation,
  ) =>
    createRuntimeCommand(runtime, {
      label,
      scheduler: localMutationScheduler,
      concurrency: {
        mode: "serial",
        key: ({ environmentId }: { readonly environmentId: EnvironmentId }) => environmentId,
      },
      execute: Effect.fn("EnvironmentShell.localMutation")(function* (target: {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
      }) {
        const shells = yield* EnvironmentShells.EnvironmentShells;
        return yield* shells.applyLocalMutation(
          target.environmentId,
          buildMutation(target.threadId, yield* DateTime.now),
        );
      }),
    });

  const archiveLocalThread = makeLocalThreadCommand(
    "environment-shell:local-archive",
    (threadId, at) => ({ kind: "archive", threadId, at }),
  );
  const unarchiveLocalThread = makeLocalThreadCommand(
    "environment-shell:local-unarchive",
    (threadId, at) => ({ kind: "unarchive", threadId, at }),
  );
  const deleteLocalThread = makeLocalThreadCommand(
    "environment-shell:local-delete",
    (threadId) => ({
      kind: "delete",
      threadId,
    }),
  );

  return {
    stateAtom,
    stateValueAtom,
    commandHistoryAtom: Atom.family((id: EnvironmentId) =>
      Atom.make((get) => get(stateValueAtom(id)).commandHistory),
    ),
    statusAtom,
    hasSnapshotAtom,
    archiveLocalThread,
    unarchiveLocalThread,
    deleteLocalThread,
  };
}

export {
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentShellStatus,
  type LocalShellThreadMutationResult,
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
