import { ConnectionOnboarding } from "@t3tools/client-runtime/connection";
import { startSandboxConnectionPruning } from "@t3tools/client-runtime/state/connections";
import { createEnvironmentPresentationAtoms } from "@t3tools/client-runtime/state/presentation";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  catalogEntryDisplayLabel,
  isSandboxCatalogEntry,
  isSandboxDeletedErrorMessage,
} from "@t3tools/client-runtime/state/sandbox-logic";
import {
  createEnvironmentShellAtoms,
  createEnvironmentSnapshotAtom,
} from "@t3tools/client-runtime/state/shell";
import { createMcpFailuresAtom } from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentCatalog } from "./environmentCatalog.ts";
import { preferencesAtom, readPreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";

export { environmentCatalog };

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const sandboxNameScriptAtom = Atom.make(
  (get) => get(preferencesAtom).sandboxNameScript,
).pipe(Atom.withLabel("nitro:sandbox-name-script"));

export const environmentDisplayLabelsAtom = Atom.make((get): ReadonlyMap<EnvironmentId, string> => {
  const script = get(sandboxNameScriptAtom);
  const labels = new Map<EnvironmentId, string>();
  for (const [environmentId, entry] of get(environmentCatalog.catalogValueAtom).entries) {
    labels.set(environmentId, catalogEntryDisplayLabel(entry, script));
  }
  return labels;
}).pipe(Atom.withLabel("nitro:environment-display-labels"));
export const mcpFailuresByEnvironmentAtom = createMcpFailuresAtom(environmentPresentations);

export const environmentShell = createEnvironmentShellAtoms(connectionAtomRuntime);
export const environmentSnapshotAtom = createEnvironmentSnapshotAtom(environmentShell.stateAtom);

export const isDeletedSandboxEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): boolean => {
    const entry = get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
    if (
      !entry ||
      entry.target._tag === "PrimaryConnectionTarget" ||
      !isSandboxCatalogEntry(entry)
    ) {
      return false;
    }
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    if (presentation?.connection.phase === "connected") return false;
    if (isSandboxDeletedErrorMessage(presentation?.connection.error)) return true;
    const connectionState = get(environmentCatalog.stateAtom(environmentId));
    return (
      AsyncResult.isSuccess(connectionState) &&
      isSandboxDeletedErrorMessage(connectionState.value.lastFailure?.message)
    );
  }).pipe(Atom.withLabel(`nitro:sandbox:is-deleted:${environmentId}`)),
);

export function isDeletedSandboxEnvironment(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(isDeletedSandboxEnvironmentAtom(environmentId));
}

/** Threads this device holds from an environment; a deleted sandbox that never loaded holds none. */
function localThreadCount(environmentId: EnvironmentId): number {
  return Option.match(
    appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).snapshot,
    {
      onNone: () => 0,
      onSome: (snapshot) => snapshot.threads.length + snapshot.archivedThreads.length,
    },
  );
}

const deletedSandboxIdsAtom = Atom.make((get): string => {
  const ids: Array<EnvironmentId> = [];
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    if (get(isDeletedSandboxEnvironmentAtom(environmentId))) ids.push(environmentId);
  }
  return ids.join("\n");
}).pipe(Atom.withLabel("nitro:sandbox:deleted-ids"));

/**
 * Removes this device's sandbox connections older than the preference, and deleted sandboxes'
 * as they are found (pausing those holding threads), for the app's life.
 */
export function startOldSandboxConnectionPruning(options?: {
  readonly isAsleep?: (environmentId: EnvironmentId) => boolean;
  readonly subscribeAsleep?: (onChange: () => void) => () => void;
}): () => void {
  let retentionDays = readPreferences().sandboxConnectionRetentionDays;
  return startSandboxConnectionPruning({
    registry: appAtomRegistry,
    command: environmentCatalog.pruneStaleSandboxConnections,
    options: () => ({
      retentionDays: readPreferences().sandboxConnectionRetentionDays,
      isGone: isDeletedSandboxEnvironment,
      ...(options?.isAsleep === undefined ? {} : { isAsleep: options.isAsleep }),
      hasLocalThreads: (environmentId) => localThreadCount(environmentId) > 0,
    }),
    subscribe: (onChange) => {
      const stopPreferences = appAtomRegistry.subscribe(preferencesAtom, (preferences) => {
        if (preferences.sandboxConnectionRetentionDays === retentionDays) return;
        retentionDays = preferences.sandboxConnectionRetentionDays;
        onChange();
      });
      const stopDeleted = appAtomRegistry.subscribe(deletedSandboxIdsAtom, (ids) => {
        if (ids !== "") onChange();
      });
      const stopAsleep = options?.subscribeAsleep?.(onChange);
      return () => {
        stopPreferences();
        stopDeleted();
        stopAsleep?.();
      };
    },
  });
}

export async function forgetDeletedSandboxEnvironment(environmentId: EnvironmentId): Promise<void> {
  await runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId, {
    label: "nitro:sandbox:forget-environment",
    reportFailure: false,
    reportDefect: false,
  });
}

/** Changes the address of a paired environment; its server sets its name. */
export const updateBearerConnection = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:update-bearer",
  concurrency: {
    mode: "serial",
    key: (input: { readonly environmentId: EnvironmentId }) => input.environmentId,
  },
  execute: (input: { readonly environmentId: EnvironmentId; readonly httpBaseUrl: string }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.updateBearer(input)),
    ),
});

export const connectPairingUrl = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:connect-pairing-url",
  concurrency: { mode: "singleFlight", key: (pairingUrl: string) => pairingUrl },
  execute: (pairingUrl: string) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.registerPairing({ pairingUrl })),
    ),
});

export const connectExpectedPairingUrl = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:connect-expected-pairing-url",
  concurrency: {
    mode: "singleFlight",
    key: (input: { readonly pairingUrl: string; readonly expectedEnvironmentId: EnvironmentId }) =>
      input.pairingUrl,
  },
  execute: (input: {
    readonly pairingUrl: string;
    readonly expectedEnvironmentId: EnvironmentId;
  }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.registerPairing(input)),
    ),
});

export const reachesEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:reaches-environment",
  execute: (input: { readonly host: string; readonly environmentId: EnvironmentId }) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.reaches(input)),
    ),
});

export const pairRouteDirectly = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:connection:pair-route-directly",
  concurrency: {
    mode: "singleFlight",
    key: (input: ConnectionOnboarding.DirectPairingInput) => input.routeId,
  },
  execute: (input: ConnectionOnboarding.DirectPairingInput) =>
    ConnectionOnboarding.ConnectionOnboarding.pipe(
      Effect.flatMap((onboarding) => onboarding.pairDirectly(input)),
    ),
});
