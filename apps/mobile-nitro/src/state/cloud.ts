import {
  hasRelayRoute,
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  createManagedRelayQueryManager,
  deregisterManagedRelayEnvironment,
  ManagedRelay,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import { createRelayEnvironmentDiscoveryAtoms } from "@t3tools/client-runtime/state/relay";
import {
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { T3Clerk } from "app-t3clerk";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import type { ViewController } from "react-nitro-renderer";

import {
  setPushRegistrationSession,
  unregisterPushDevice,
} from "../features/notifications/pushRegistration.ts";
import { CLERK_PUBLISHABLE_KEY, CLERK_RELAY_JWT_TEMPLATE } from "../cloud/config.ts";
import { connectionAtomRuntime, relayAtomRuntime } from "../connection/runtime.ts";
import { environmentCatalog } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";

export interface CloudAccount {
  readonly userId: string;
  readonly email: string | null;
}

/** The signed-in T3 Connect account, or `null`. Read with `useAtomValue`. */
export const cloudAccountAtom = Atom.make<CloudAccount | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:cloud-account"),
);

export const relayEnvironmentDiscovery =
  createRelayEnvironmentDiscoveryAtoms(connectionAtomRuntime);

/** Environments on the account that this device has not added yet. */
export const availableRelayEnvironmentsAtom = Atom.make((get) => {
  const discovery = get(relayEnvironmentDiscovery.stateValueAtom);
  const catalog = get(environmentCatalog.catalogValueAtom);
  const registered = new Set<string>();
  for (const [environmentId, entry] of catalog.entries) {
    if (hasRelayRoute(entry)) registered.add(environmentId);
  }
  return [...discovery.environments.values()].filter(
    (entry) => !registered.has(entry.environment.environmentId),
  );
}).pipe(Atom.withLabel("nitro:available-relay-environments"));

/** False until Clerk has loaded the stored client, like Clerk's `isLoaded`. */
export const cloudAccountLoadedAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:cloud-account-loaded"),
);

/** The account's registered servers, for the T3 Connect profile page. */
export const managedRelayQueries = createManagedRelayQueryManager(relayAtomRuntime);

export const deregisterRelayEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:cloud:deregister-environment",
  concurrency: {
    mode: "serial",
    key: (input: { readonly accountId: string; readonly environmentId: EnvironmentId }) =>
      input.accountId,
  },
  execute: (input, registry) => deregisterManagedRelayEnvironment(registry, input),
});

let clerk: T3Clerk | undefined;
const nativeClerk = () => (clerk ??= new T3Clerk());

let started: Promise<void> | undefined;

const readRelayClerkToken = async () =>
  (await nativeClerk().getToken(CLERK_RELAY_JWT_TEMPLATE)) ?? null;

function activate(): void {
  const user = nativeClerk().getUser();
  if (user === undefined) {
    deactivate();
    return;
  }
  const session = { accountId: user.id, readClerkToken: readRelayClerkToken };
  setManagedRelaySession(appAtomRegistry, session);
  setPushRegistrationSession(session);
  appAtomRegistry.set(cloudAccountAtom, { userId: user.id, email: user.primaryEmail ?? null });
}

function deactivate(): void {
  setPushRegistrationSession(null);
  setManagedRelaySession(appAtomRegistry, null);
  appAtomRegistry.set(cloudAccountAtom, null);
}

/** Configures Clerk and restores a stored session. Call once at app start; later calls share it. */
export function startCloudAccount(): Promise<void> {
  started ??= nativeClerk()
    .configure(CLERK_PUBLISHABLE_KEY)
    .then(() => {
      activate();
      appAtomRegistry.set(cloudAccountLoadedAtom, true);
    })
    .catch((error: unknown) => {
      started = undefined;
      throw error;
    });
  return started;
}

/**
 * Presents the T3 Account sheet (Clerk's sign-in, then its profile with `connectPage` as the
 * "T3 Connect" page). Signing out from the profile drops this device's relay state too.
 */
export async function presentCloudAccount(connectPage: ViewController): Promise<void> {
  await startCloudAccount();
  nativeClerk().presentAccount(
    connectPage,
    activate,
    () => void signOutOfConnect().catch(() => undefined),
    () => undefined,
  );
}

const resetRelayTokenCache = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:cloud:reset-relay-token-cache",
  execute: (_input: void) =>
    ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
});

/** Drops relay environments and relay tokens locally, then ends the Clerk session. */
export async function signOutOfConnect(): Promise<void> {
  // Before the session ends, so the relay stops pushing to this device.
  await unregisterPushDevice(readRelayClerkToken).catch(() => undefined);
  deactivate();
  for (const command of [environmentCatalog.removeRelayEnvironments, resetRelayTokenCache]) {
    const result = await runAtomCommand(appAtomRegistry, command, undefined);
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
  }
  await nativeClerk().signOut();
}

/** Adds a discovered relay environment to this device's catalog. */
export async function connectRelayEnvironment(
  environmentId: EnvironmentId,
  label: string,
): Promise<void> {
  const result = await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.register,
    new RelayConnectionRegistration({
      target: new RelayConnectionTarget({ environmentId, label }),
    }),
  );
  if (result._tag !== "Success") throw squashAtomCommandFailure(result);
}
