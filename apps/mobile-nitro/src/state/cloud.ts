import {
  hasRelayRoute,
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  createManagedRelayQueryManager,
  deregisterManagedRelayEnvironment,
  ManagedRelay,
  managedRelaySessionAtom,
  readManagedRelaySnapshotState,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  buildNativeSignInUrl,
  createAccountAtoms,
  createNativeSignIn,
  type NativeSignIn,
  parseNativeSignInCallbackUrl,
} from "@t3tools/client-runtime/state/cabricodeAccount";
import { createRelayEnvironmentDiscoveryAtoms } from "@t3tools/client-runtime/state/relay";
import {
  type AtomCommand,
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayHostRequest } from "@t3tools/contracts/relay";
import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import {
  appUrlScheme,
  setPushRegistrationSession,
  unregisterPushDevice,
} from "../features/notifications/pushRegistration.ts";
import { makeCabriCodeAuth } from "../cloud/cabricodeAuth.ts";
import { HOSTED_APP_URL, RELAY_URL } from "../cloud/config.ts";
import { connectionAtomRuntime, relayAtomRuntime } from "../connection/runtime.ts";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { platformFetch } from "../platform/globals.ts";
import { openUrl, t3Platform } from "../platform/native.ts";
import { markStartupPhase } from "../platform/startupTrace.ts";
import { storeOrgDefaults } from "./cabricodeOrgDefaults.ts";
import { environmentCatalog } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";
import { forgetRelayAccount, rememberRelayAccount } from "./relaySessionRestore.ts";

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

/** False until the stored session has been read. */
export const cloudAccountLoadedAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:cloud-account-loaded"),
);

/** The account's registered servers, for the T3 Connect profile page. */
export const managedRelayQueries = createManagedRelayQueryManager(relayAtomRuntime, {
  onHostLinked: (registry) =>
    void runAtomCommand(registry, relayEnvironmentDiscovery.refreshAfterMutation, undefined),
});

export const deregisterRelayEnvironment = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:cloud:deregister-environment",
  concurrency: {
    mode: "serial",
    key: (input: { readonly accountId: string; readonly environmentId: EnvironmentId }) =>
      input.accountId,
  },
  execute: (input, registry) => deregisterManagedRelayEnvironment(registry, input),
});

export const decideManagedRelayHostRequestCommand = createRuntimeCommand(relayAtomRuntime, {
  label: "nitro:managed-relay:decide-host-request",
  concurrency: { mode: "serial", key: (input: { readonly accountId: string }) => input.accountId },
  execute: (input: Parameters<typeof managedRelayQueries.decideHostRequest>[1], registry) =>
    managedRelayQueries.decideHostRequest(registry, input),
});

const EMPTY_HOST_REQUESTS_ATOM = Atom.make(
  AsyncResult.success<ReadonlyArray<RelayHostRequest>>([]),
).pipe(Atom.keepAlive, Atom.withLabel("nitro:managed-relay:host-requests:none"));

/** Pending and approved machine requests. Polls while a component reads it. */
export function useManagedRelayHostRequests() {
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  const result = useAtomValue(
    accountId === null ? EMPTY_HOST_REQUESTS_ATOM : managedRelayQueries.hostRequestsAtom(accountId),
  );
  return {
    ...readManagedRelaySnapshotState(result),
    accountId,
    refresh: () => {
      if (accountId !== null) managedRelayQueries.refreshHostRequests(appAtomRegistry, accountId);
    },
  };
}

const auth = makeCabriCodeAuth({
  relayUrl: RELAY_URL,
  storage: t3Platform,
  fetch: platformFetch,
});

let started: Promise<void> | undefined;
let retryOnActiveInstalled = false;

function ensureRetryOnActive(): void {
  if (retryOnActiveInstalled) return;
  retryOnActiveInstalled = true;
  onAppStateChange((state) => {
    if (state === "active" && !appAtomRegistry.get(cloudAccountLoadedAtom)) {
      void startCloudAccount().catch(() => undefined);
    }
  });
}

const readRelayToken = async () => {
  markStartupPhase("Relay account token started");
  try {
    return await auth.port.getJwt();
  } finally {
    markStartupPhase("Relay account token finished");
  }
};

function activate(user: { readonly id: string; readonly email: string }): void {
  // The same account keeps the session restored at launch, so its connects stay authorized.
  setManagedRelaySession(appAtomRegistry, {
    accountId: user.id,
    readClerkToken: readRelayToken,
  });
  rememberRelayAccount(user.id, readRelayToken);
  const managedSession = appAtomRegistry.get(managedRelaySessionAtom);
  setPushRegistrationSession(
    managedSession && {
      accountId: managedSession.accountId,
      readClerkToken: () => Effect.runPromise(managedSession.readClerkToken()),
    },
  );
  appAtomRegistry.set(cloudAccountAtom, { userId: user.id, email: user.email });
}

function deactivate(): void {
  forgetRelayAccount();
  setPushRegistrationSession(null);
  setManagedRelaySession(appAtomRegistry, null);
  storeOrgDefaults(null);
  appAtomRegistry.set(cloudAccountAtom, null);
}

async function readAccount(): Promise<void> {
  const session = await auth.port.getSession();
  if (session === null) deactivate();
  else activate(session.user);
}

// A sign-in, or a session the server ended while the app was using it.
auth.port.subscribe(() => void readAccount().catch(() => undefined));

/** Restores a stored session. Call once at app start; later calls share it. */
export function startCloudAccount(): Promise<void> {
  ensureRetryOnActive();
  if (started === undefined) {
    markStartupPhase("Account restore started");
    started = readAccount()
      .then(() => appAtomRegistry.set(cloudAccountLoadedAtom, true))
      .catch((error: unknown) => {
        started = undefined;
        throw error;
      })
      .finally(() => markStartupPhase("Account restore finished"));
  }
  return started;
}

/** Resolves with a challenge for `completeConnectMfa` when the account also wants a code. */
export async function signInToConnect(credentials: {
  readonly email: string;
  readonly password: string;
}): Promise<string | null> {
  const challenge = await auth.signIn(credentials);
  if (challenge === null) await readAccount();
  return challenge;
}

export async function completeConnectMfa(
  proof: Parameters<typeof auth.completeMfa>[0],
): Promise<void> {
  await auth.completeMfa(proof);
  await readAccount();
}

export const previewInvitation = auth.previewInvitation;

/**
 * Joins the inviting organization, with a new account when the invited email has none. Resolves
 * with a challenge for `completeConnectMfa` when the account it has also wants a code.
 */
export async function joinConnectOrganization(
  join: Parameters<typeof auth.joinOrganization>[0],
): Promise<string | null> {
  const challenge = await auth.joinOrganization(join);
  if (challenge === null) await readAccount();
  return challenge;
}

const resetRelayTokenCache = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:cloud:reset-relay-token-cache",
  execute: (_input: void) =>
    ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
});

async function dropRelayState(): Promise<void> {
  for (const command of [environmentCatalog.removeRelayEnvironments, resetRelayTokenCache]) {
    const result = await runAtomCommand(appAtomRegistry, command, undefined);
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
  }
}

/** Drops relay environments and relay tokens locally, then ends the session. */
export async function signOutOfConnect(): Promise<void> {
  // Before the session ends, so the relay stops pushing to this device.
  await unregisterPushDevice(readRelayToken).catch(() => undefined);
  deactivate();
  await dropRelayState();
  await auth.signOut();
}

/** The signed-in person's organizations, password and sessions. */
export const cabricodeAccount = createAccountAtoms(relayAtomRuntime, {
  label: "nitro:cabricode",
  relayUrl: () => RELAY_URL,
});

export const inviteMember = auth.inviteMember;

/** Runs an account command and throws what the cloud refused it with. */
export async function runAccountCommand<W, A, E>(
  command: AtomCommand<W, A, E>,
  input: W,
): Promise<A> {
  const result = await runAtomCommand(appAtomRegistry, command, input, {
    reportFailure: false,
    reportDefect: false,
  });
  if (result._tag !== "Success") throw squashAtomCommandFailure(result);
  return result.value;
}

/**
 * Relay tokens, saved routes and the server list belong to the organization that was active when
 * they were read, so changing it (switching or leaving) drops them and reads again.
 */
export async function changeConnectOrganization(change: () => Promise<unknown>): Promise<void> {
  await change();
  // Swapping the session in place would keep its readers, so it has to go away first.
  setManagedRelaySession(appAtomRegistry, null);
  storeOrgDefaults(null);
  const [cleanUp] = await Promise.allSettled([dropRelayState()]);
  await readAccount();
  const accountId = appAtomRegistry.get(managedRelaySessionAtom)?.accountId;
  if (accountId !== undefined) managedRelayQueries.refreshEnvironments(appAtomRegistry, accountId);
  await runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refreshAfterMutation, undefined);
  if (cleanUp.status === "rejected") throw cleanUp.reason;
}

// Kept in memory only, so a link cannot sign the app in after a restart.
let pendingSignIn: NativeSignIn | null = null;
const signInScheme = () => appUrlScheme(t3Platform().getAppBuild().bundleId);

/** Opens the provider in the system browser, which answers through `finishProviderSignIn`. */
export function startProviderSignIn(providerId: string): void {
  pendingSignIn = createNativeSignIn((length) => new Uint8Array(t3Platform().randomBytes(length)));
  openUrl(
    buildNativeSignInUrl({
      appUrl: HOSTED_APP_URL,
      scheme: signInScheme(),
      signIn: pendingSignIn,
      providerId,
    }),
  );
}

/** Resolves whether `url` answered the sign-in this app started. */
export async function finishProviderSignIn(url: string): Promise<boolean> {
  if (pendingSignIn === null) return false;
  const { state, codeVerifier } = pendingSignIn;
  const token = parseNativeSignInCallbackUrl(url, { scheme: signInScheme(), state });
  if (token === null) return false;
  pendingSignIn = null;
  await auth.signInWithCode({ token, state, code_verifier: codeVerifier });
  await readAccount();
  return true;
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
