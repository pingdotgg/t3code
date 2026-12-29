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
  setRelayEnvironmentsHidden,
} from "@t3tools/client-runtime/relay";
import { createRelayEnvironmentDiscoveryAtoms } from "@t3tools/client-runtime/state/relay";
import {
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayHostRequest } from "@t3tools/contracts/relay";
import {
  createTeamRelayAccountController,
  finishTruSphereSignIn,
  revokeTeamRelayKey,
  startTruSphereSignIn,
  type TeamRelayAccount,
} from "@t3tools/client-runtime/team-relay-account";
import { useAtomValue } from "@effect/atom-react";
import { T3Clerk } from "app-t3clerk";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { ViewController } from "nitro-ui-renderer";

import {
  setPushRegistrationSession,
  unregisterPushDevice,
} from "../features/notifications/pushRegistration.ts";
import {
  CLERK_PUBLISHABLE_KEY,
  CLERK_RELAY_JWT_TEMPLATE,
  IS_TEAM_RELAY_ACCOUNT,
  TEAM_RELAY_CONFIG,
  TEAM_RELAY_RETURN_URL,
} from "../cloud/config.ts";
import {
  deleteStoredTeamRelayAccount,
  getTeamRelayAccount,
  loadStoredTeamRelayAccount,
  loadTeamRelayDataOwner,
  registerTeamRelayInactiveHandler,
  saveStoredTeamRelayAccount,
  saveTeamRelayDataOwner,
  setTeamRelayAccountState,
} from "../cloud/teamRelayStore.ts";
import { connectionAtomRuntime, relayAtomRuntime } from "../connection/runtime.ts";
import { clearMessagingPrefs } from "../features/messaging/messagingPrefsStore.ts";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { t3Platform } from "../platform/native.ts";
import { markStartupPhase } from "../platform/startupTrace.ts";
import { environmentCatalog } from "./environments.ts";
import { savePreferences } from "./preferences.ts";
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

/** False until Clerk has loaded the stored client, like Clerk's `isLoaded`. */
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

let clerk: T3Clerk | undefined;
const nativeClerk = () => (clerk ??= new T3Clerk());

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

const readRelayClerkToken = async () => {
  markStartupPhase("Clerk relay token started");
  try {
    return (await nativeClerk().getToken(CLERK_RELAY_JWT_TEMPLATE)) ?? null;
  } finally {
    markStartupPhase("Clerk relay token finished");
  }
};

function activate(): void {
  const user = nativeClerk().getUser();
  if (user === undefined) {
    deactivate();
    return;
  }
  // The same account keeps the session restored at launch, so its connects stay authorized.
  setManagedRelaySession(appAtomRegistry, {
    accountId: user.id,
    readClerkToken: readRelayClerkToken,
  });
  rememberRelayAccount(user.id, readRelayClerkToken);
  const managedSession = appAtomRegistry.get(managedRelaySessionAtom);
  setPushRegistrationSession(
    managedSession && {
      accountId: managedSession.accountId,
      readClerkToken: () => Effect.runPromise(managedSession.readClerkToken()),
    },
  );
  appAtomRegistry.set(cloudAccountAtom, { userId: user.id, email: user.primaryEmail ?? null });
}

function deactivate(): void {
  forgetRelayAccount();
  setPushRegistrationSession(null);
  setManagedRelaySession(appAtomRegistry, null);
  appAtomRegistry.set(cloudAccountAtom, null);
}

function restoreClerkSession(): Promise<void> {
  markStartupPhase("Clerk restore started");
  return nativeClerk()
    .configure(CLERK_PUBLISHABLE_KEY)
    .finally(() => markStartupPhase("Clerk restore finished"));
}

const TRUSPHERE_RETURN = "://auth/trusphere-return";

let waitingForReturn: {
  readonly state: string | null;
  readonly resolve: (result: { readonly type: string; readonly url?: string }) => void;
} | null = null;

const signInState = (url: string): string | null => {
  try {
    return new URL(url).searchParams.get("state");
  } catch {
    return null;
  }
};

/**
 * Takes `<scheme>://auth/trusphere-return` links from the system browser. Any app can open one, so
 * a link for another sign-in is ignored and the one under way keeps waiting.
 */
export function handleTruSphereReturnUrl(url: string): boolean {
  if (!url.includes(TRUSPHERE_RETURN)) return false;
  const waiting = waitingForReturn;
  if (waiting === null || waiting.state === null || signInState(url) !== waiting.state) return true;
  waitingForReturn = null;
  waiting.resolve({ type: "success", url });
  return true;
}

const startSignInCommand = createRuntimeCommand(relayAtomRuntime, {
  label: "nitro:cloud:start-trusphere-sign-in",
  execute: (input: Parameters<typeof startTruSphereSignIn>[0]) =>
    startTruSphereSignIn(input).pipe(Effect.exit),
});

const finishSignInCommand = createRuntimeCommand(relayAtomRuntime, {
  label: "nitro:cloud:finish-trusphere-sign-in",
  execute: (input: Parameters<typeof finishTruSphereSignIn>[0]) =>
    finishTruSphereSignIn(input).pipe(Effect.exit),
});

const revokeKeyCommand = createRuntimeCommand(relayAtomRuntime, {
  label: "nitro:cloud:revoke-team-relay-key",
  execute: (account: TeamRelayAccount) => revokeTeamRelayKey(account).pipe(Effect.exit),
});

/** The command's own outcome; interruption or a runtime that failed to start rejects. */
async function commandValue<A>(running: Promise<AtomCommandResult<A, unknown>>): Promise<A> {
  const result = await running;
  if (result._tag !== "Success") throw squashAtomCommandFailure(result);
  return result.value;
}

const resetRelayTokenCache = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:cloud:reset-relay-token-cache",
  execute: (_input: void) =>
    ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
});

/** Runs every step even when one fails, then rejects if any did. */
async function removeAccountDataLocal(): Promise<void> {
  await savePreferences({ accessibleNavigationTabs: [] }).catch(() => undefined);
  const [prefs, ...results] = await Promise.all([
    Promise.allSettled([clearMessagingPrefs()]),
    runAtomCommand(appAtomRegistry, environmentCatalog.removeRelayEnvironments, undefined),
    runAtomCommand(appAtomRegistry, resetRelayTokenCache, undefined),
  ]);
  for (const result of results) {
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
  }
  if (prefs[0].status === "rejected") throw prefs[0].reason;
}

const truSphereAccount = createTeamRelayAccountController({
  getConfig: () => TEAM_RELAY_CONFIG && { ...TEAM_RELAY_CONFIG, returnUrl: TEAM_RELAY_RETURN_URL },
  getCurrentAccount: getTeamRelayAccount,
  setCurrentAccount: (account) => {
    setTeamRelayAccountState(account);
    appAtomRegistry.set(
      cloudAccountAtom,
      account && {
        userId: account.personId,
        email: account.displayName.trim() ? account.displayName : null,
      },
    );
  },
  setLoaded: (loaded) => appAtomRegistry.set(cloudAccountLoadedAtom, loaded),
  setManagedSession: (session) => {
    setManagedRelaySession(appAtomRegistry, session);
    if (session === null) forgetRelayAccount();
    else rememberRelayAccount(session.accountId, session.readClerkToken);
  },
  setRelayEnvironmentsHidden: (hidden) => setRelayEnvironmentsHidden(appAtomRegistry, hidden),
  loadStoredAccount: async () => loadStoredTeamRelayAccount(),
  saveStoredAccount: async (account) => saveStoredTeamRelayAccount(account),
  deleteStoredAccount: async () => deleteStoredTeamRelayAccount(),
  loadDataOwner: async () => loadTeamRelayDataOwner(),
  saveDataOwner: async (accountId) => saveTeamRelayDataOwner(accountId),
  startSignIn: (input) => commandValue(runAtomCommand(appAtomRegistry, startSignInCommand, input)),
  openBrowserAuth: async (authorizeUrl) => {
    waitingForReturn?.resolve({ type: "cancel" });
    const returned = new Promise<{ readonly type: string; readonly url?: string }>((resolve) => {
      waitingForReturn = { state: signInState(authorizeUrl), resolve };
    });
    await t3Platform().openURL(authorizeUrl);
    return returned;
  },
  finishSignIn: (input) =>
    commandValue(runAtomCommand(appAtomRegistry, finishSignInCommand, input)),
  revokeKey: (account) => commandValue(runAtomCommand(appAtomRegistry, revokeKeyCommand, account)),
  restoreDrafts: async () => undefined,
  cleanUpAccountData: removeAccountDataLocal,
  requestOnboarding: () => undefined,
  clearOnboarding: () => undefined,
});

registerTeamRelayInactiveHandler(truSphereAccount.handleInactiveKey);

export const signInWithTruSphere = truSphereAccount.signIn;
export const signOutOfTruSphere = truSphereAccount.signOut;

/** Configures the account provider and restores a stored session. Call once at app start. */
export function startCloudAccount(): Promise<void> {
  if (IS_TEAM_RELAY_ACCOUNT) {
    // Secure storage may be unreadable in the background; restoring again is free once it worked.
    started ??= Promise.resolve().then(() => {
      onAppStateChange((state) => {
        if (state === "active") void truSphereAccount.restore();
      });
    });
    return started.then(truSphereAccount.restore);
  }
  ensureRetryOnActive();
  started ??= restoreClerkSession()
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
 * Presents Clerk's account sheet. TruSphere builds use signInWithTruSphere instead.
 * Signing out drops this device's relay state too.
 * `onAccountSignedIn` runs once the sheet closes on an account that signed in while it was open.
 */
export async function presentCloudAccount(
  connectPage: ViewController,
  onAccountSignedIn?: (accountId: string) => void,
  onDismiss?: () => void,
): Promise<void> {
  await startCloudAccount();
  const before = appAtomRegistry.get(cloudAccountAtom)?.userId ?? null;
  nativeClerk().presentAccount(
    connectPage,
    activate,
    () => void signOutOfConnect().catch(() => undefined),
    () => {
      onDismiss?.();
      const after = appAtomRegistry.get(cloudAccountAtom)?.userId ?? null;
      if (after !== null && after !== before) onAccountSignedIn?.(after);
    },
  );
}

/** Drops relay environments and relay tokens locally, then ends the account session. */
export async function signOutOfConnect(): Promise<void> {
  // Before the session ends, so the relay stops pushing to this device.
  await unregisterPushDevice(readRelayClerkToken).catch(() => undefined);
  deactivate();
  await removeAccountDataLocal();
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
