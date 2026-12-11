import type { useAuth, useClerk } from "@clerk/react";
import { useAtomValue } from "@effect/atom-react";
import { hasRelayRoute } from "@t3tools/client-runtime/connection";
import { Atom } from "effect/reactivity";
import { useEffect, useSyncExternalStore, type ComponentType, type ReactNode } from "react";

import { ELECTRON_CLERK_SESSION_STORAGE_KEY, hasCloudPublicConfig } from "../../cloud/publicConfig";
import { environmentCatalog } from "../../connection/catalog";
import { isElectron } from "../../env";

const clerkPublishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined;

type ElectronManagedAuthShellComponent = ComponentType<{
  readonly publishableKey: string;
}>;

export type ManagedClerkInstance = ReturnType<typeof useClerk>;

export interface ClerkAuthOptions {
  readonly treatPendingAsSignedOut?: boolean;
}

export interface ClerkAuthSnapshot {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean | undefined;
  readonly userId: string | null | undefined;
  readonly getToken: ReturnType<typeof useAuth>["getToken"];
}

export interface ElectronClerkBridgeSnapshot {
  readonly clerk: ManagedClerkInstance;
  readonly clerkStatus: ManagedClerkInstance["status"];
  readonly defaultAuth: ClerkAuthSnapshot;
  readonly includePendingAuth: ClerkAuthSnapshot;
}

interface ElectronSidebarAvatarHostEntry {
  readonly id: string;
  readonly element: HTMLElement;
}

const hasRelayEnvironmentAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  for (const entry of catalog.entries.values()) {
    if (hasRelayRoute(entry)) return true;
  }
  return false;
}).pipe(Atom.withLabel("electron-clerk:has-relay-environment"));

type ElectronClerkLifecycleState =
  | { readonly status: "idle" }
  | {
      readonly status: "loading";
      readonly attemptId: number;
      readonly shell: ElectronManagedAuthShellComponent | null;
      readonly promise: Promise<ElectronManagedAuthShellComponent | null> | null;
    }
  | {
      readonly status: "ready";
      readonly shell: ElectronManagedAuthShellComponent;
      readonly bridgeOwner: symbol;
      readonly bridgeSnapshot: ElectronClerkBridgeSnapshot;
    }
  | {
      readonly status: "failed";
      readonly attemptId: number;
      readonly error: unknown;
    };

const INITIAL_CLERK_STATE: ElectronClerkLifecycleState = { status: "idle" };

let clerkState: ElectronClerkLifecycleState = INITIAL_CLERK_STATE;
let nextClerkAttemptId = 0;
const signInAccountTracker: {
  observed: string | null | undefined;
  pending: string | null;
} = {
  observed: undefined,
  pending: null,
};
const sidebarAvatarHostRegistry: {
  nextId: number;
  hosts: ReadonlyArray<ElectronSidebarAvatarHostEntry>;
} = {
  nextId: 0,
  hosts: [],
};

const electronClerkListeners = new Set<() => void>();
const electronClerkBridgeListeners = new Set<() => void>();
const electronSidebarAvatarListeners = new Set<() => void>();

function notifyElectronClerkListeners(): void {
  for (const listener of electronClerkListeners) listener();
}

function notifyElectronClerkBridgeListeners(): void {
  for (const listener of electronClerkBridgeListeners) listener();
}

function notifyElectronSidebarAvatarListeners(): void {
  for (const listener of electronSidebarAvatarListeners) listener();
}

function subscribeElectronClerkState(listener: () => void): () => void {
  electronClerkListeners.add(listener);
  return () => {
    electronClerkListeners.delete(listener);
  };
}

export function subscribeElectronClerkBridge(listener: () => void): () => void {
  electronClerkBridgeListeners.add(listener);
  return () => {
    electronClerkBridgeListeners.delete(listener);
  };
}

function subscribeElectronSidebarAvatarHosts(listener: () => void): () => void {
  electronSidebarAvatarListeners.add(listener);
  return () => {
    electronSidebarAvatarListeners.delete(listener);
  };
}

function sameAuthSnapshot(a: ClerkAuthSnapshot, b: ClerkAuthSnapshot): boolean {
  return (
    a.isLoaded === b.isLoaded &&
    a.isSignedIn === b.isSignedIn &&
    a.userId === b.userId &&
    a.getToken === b.getToken
  );
}

function startElectronManagedAuthShellLoad(): Promise<ElectronManagedAuthShellComponent | null> {
  if (clerkState.status === "ready") {
    return Promise.resolve(clerkState.shell);
  }
  if (clerkState.status === "loading") {
    if (clerkState.shell !== null) {
      return Promise.resolve(clerkState.shell);
    }
    if (clerkState.promise !== null) {
      return clerkState.promise;
    }
  }
  const attemptId = ++nextClerkAttemptId;
  const promise = import("./ElectronManagedAuthShell")
    .then((module) => {
      if (clerkState.status !== "loading" || clerkState.attemptId !== attemptId) {
        return module.default;
      }
      clerkState = {
        status: "loading",
        attemptId,
        shell: module.default,
        promise: null,
      };
      notifyElectronClerkListeners();
      return module.default;
    })
    .catch((error: unknown) => {
      if (clerkState.status !== "loading" || clerkState.attemptId !== attemptId) {
        return null;
      }
      clerkState = {
        status: "failed",
        attemptId,
        error,
      };
      notifyElectronClerkListeners();
      return null;
    });
  clerkState = {
    status: "loading",
    attemptId,
    shell: null,
    promise,
  };
  notifyElectronClerkListeners();
  return promise;
}

function requestElectronClerk(): void {
  if (clerkState.status !== "idle") return;
  void startElectronManagedAuthShellLoad();
}

const readElectronClerkState = () => clerkState;
const getIdleElectronClerkState = () => INITIAL_CLERK_STATE;
const readElectronClerkActive = () =>
  clerkState.status === "loading" || clerkState.status === "ready";
const readElectronClerkFailed = () => clerkState.status === "failed";
const readElectronSidebarAvatarHosts = () => sidebarAvatarHostRegistry.hosts;
const EMPTY_AVATAR_HOSTS: ReadonlyArray<ElectronSidebarAvatarHostEntry> = [];
const getEmptyAvatarHosts = () => EMPTY_AVATAR_HOSTS;
const getFalse = () => false;

function getDeferredElectronPublishableKey(): string | null {
  return isElectron && clerkPublishableKey && hasCloudPublicConfig() ? clerkPublishableKey : null;
}

export function readElectronClerkBridgeSnapshot(): ElectronClerkBridgeSnapshot | null {
  return clerkState.status === "ready" ? clerkState.bridgeSnapshot : null;
}

/** Publishes Clerk state from the permanent sibling shell to Electron Clerk consumers. */
export function publishElectronClerkBridgeSnapshot(
  owner: symbol,
  next: ElectronClerkBridgeSnapshot,
): void {
  if (clerkState.status === "ready") {
    if (clerkState.bridgeOwner !== owner) return;
    const previous = clerkState.bridgeSnapshot;
    if (
      previous.clerk === next.clerk &&
      previous.clerkStatus === next.clerkStatus &&
      sameAuthSnapshot(previous.defaultAuth, next.defaultAuth) &&
      sameAuthSnapshot(previous.includePendingAuth, next.includePendingAuth)
    ) {
      return;
    }
    clerkState = {
      ...clerkState,
      bridgeSnapshot: next,
    };
    notifyElectronClerkBridgeListeners();
    return;
  }
  if (clerkState.status !== "loading" || clerkState.shell === null) return;
  clerkState = {
    status: "ready",
    shell: clerkState.shell,
    bridgeOwner: owner,
    bridgeSnapshot: next,
  };
  notifyElectronClerkListeners();
  notifyElectronClerkBridgeListeners();
}

/** Releases bridge ownership when the permanent Electron Clerk shell unmounts. */
export function releaseElectronClerkBridgeOwner(owner: symbol): void {
  if (clerkState.status !== "ready" || clerkState.bridgeOwner !== owner) return;
  clerkState = {
    status: "loading",
    attemptId: ++nextClerkAttemptId,
    shell: clerkState.shell,
    promise: null,
  };
  notifyElectronClerkListeners();
  notifyElectronClerkBridgeListeners();
}

/** Registers a DOM slot so the sibling Electron Clerk shell can portal Clerk's UserButton into it. */
export function registerElectronSidebarAvatarHost(element: HTMLElement): () => void {
  const id = `electron-sidebar-avatar-host-${++sidebarAvatarHostRegistry.nextId}`;
  sidebarAvatarHostRegistry.hosts = [...sidebarAvatarHostRegistry.hosts, { id, element }];
  notifyElectronSidebarAvatarListeners();
  return () => {
    sidebarAvatarHostRegistry.hosts = sidebarAvatarHostRegistry.hosts.filter(
      (entry) => entry.id !== id,
    );
    notifyElectronSidebarAvatarListeners();
  };
}

export function useElectronSidebarAvatarHosts(): ReadonlyArray<{
  readonly id: string;
  readonly element: HTMLElement;
}> {
  return useSyncExternalStore(
    subscribeElectronSidebarAvatarHosts,
    readElectronSidebarAvatarHosts,
    getEmptyAvatarHosts,
  );
}

function readRememberedElectronClerkSession(): string | null {
  if (typeof window === "undefined") return "0";
  try {
    return window.localStorage.getItem(ELECTRON_CLERK_SESSION_STORAGE_KEY);
  } catch {
    return "0";
  }
}

/** True when this Electron profile previously had an active Clerk session. */
export function hasRememberedElectronClerkSession(): boolean {
  return readRememberedElectronClerkSession() === "1";
}

/** Routes that immediately consume Clerk auth context on mount. */
export function isElectronClerkAuthRoute(pathname: string): boolean {
  return (
    pathname === "/welcome" ||
    pathname === "/connect" ||
    pathname === "/connect-agent" ||
    pathname === "/approve-agent"
  );
}

/** Preloads the single shared Electron Clerk shell before first render for signed-in or auth routes. */
export async function preloadElectronManagedAuthShell(): Promise<void> {
  if (getDeferredElectronPublishableKey() === null) return;
  await startElectronManagedAuthShellLoad();
}

/** Records Clerk's loaded account state so lazily mounted onboarding never misses a fresh sign-in. */
export function recordElectronClerkLoadedAuthState(account: string | null): void {
  if (account === signInAccountTracker.observed) return;
  const previous = signInAccountTracker.observed;
  signInAccountTracker.observed = account;
  if (previous !== undefined && account !== null) {
    signInAccountTracker.pending = account;
  } else if (account === null) {
    signInAccountTracker.pending = null;
  }
}

/** Pure render-safe check for a fresh Electron sign-in observed before onboarding mounted. */
export function peekPendingElectronClerkSignInAccount(account: string | null): boolean {
  return account !== null && signInAccountTracker.pending === account;
}

/** Clears the one-shot fresh Electron sign-in marker after ConnectOnboardingDialog handles it. */
export function clearPendingElectronClerkSignInAccount(account: string | null): void {
  if (account === null || signInAccountTracker.pending !== account) return;
  signInAccountTracker.pending = null;
}

/** Retries a failed Electron Clerk shell load; false when the shell had not failed. */
export function retryFailedElectronClerkShell(): boolean {
  if (clerkState.status !== "failed") return false;
  void startElectronManagedAuthShellLoad();
  return true;
}

/** True once the Electron Clerk shell chunk failed to load, so Connect surfaces offer a retry. */
export function useElectronClerkShellFailed(): boolean {
  return useSyncExternalStore(subscribeElectronClerkState, readElectronClerkFailed, getFalse);
}

/** True once Electron Clerk has activated on demand, for a relay environment, or for a saved session. */
export function useElectronClerkActive(): boolean {
  const publishableKey = getDeferredElectronPublishableKey();
  const active = useSyncExternalStore(
    subscribeElectronClerkState,
    readElectronClerkActive,
    getFalse,
  );
  return publishableKey !== null && active;
}

/**
 * Mounts one permanent sibling Electron Clerk + managed-relay host once activated so mid-session
 * Clerk loads never wrap or remount RootRouteBranch and local-only idle sessions load 0 Clerk bytes.
 */
export function DeferredElectronAuthHost() {
  const publishableKey = getDeferredElectronPublishableKey();
  const state = useSyncExternalStore(
    subscribeElectronClerkState,
    readElectronClerkState,
    getIdleElectronClerkState,
  );
  const hasRelayEnvironment = useAtomValue(hasRelayEnvironmentAtom);
  // A profile that never recorded its Clerk state (one signed in before the flag existed) loads
  // Clerk once after first paint; Clerk then records "1" or "0".
  const rememberedSession = readRememberedElectronClerkSession();
  const shouldActivate =
    publishableKey !== null &&
    (state.status !== "idle" ||
      hasRelayEnvironment ||
      rememberedSession === "1" ||
      rememberedSession === null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the single shared Electron Clerk shell immediately when activated by a saved session, relay environment, or Clerk-consuming surface
  useEffect(() => {
    if (shouldActivate && state.status === "idle") {
      requestElectronClerk();
    }
  }, [shouldActivate, state.status]);

  if (publishableKey === null) {
    return null;
  }

  const Shell =
    state.status === "ready" ? state.shell : state.status === "loading" ? state.shell : null;
  if (Shell === null) {
    return null;
  }

  return <Shell publishableKey={publishableKey} />;
}

/**
 * Activates the single permanent sibling DeferredElectronAuthHost for Clerk-consuming routes and
 * dialogs on Electron. Children read Clerk through the bridge, which reads as unloaded until the
 * shell is ready or when it failed, so only `fallback="none"` content waits for it.
 */
export function ElectronClerkBoundary({
  children,
  fallback = "default",
}: {
  readonly children: ReactNode;
  readonly fallback?: "default" | "none";
}) {
  const publishableKey = getDeferredElectronPublishableKey();
  const state = useSyncExternalStore(
    subscribeElectronClerkState,
    readElectronClerkState,
    getIdleElectronClerkState,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- activates the single permanent sibling Electron Clerk host when an on-demand Clerk surface mounts
  useEffect(() => {
    if (publishableKey !== null && state.status === "idle") {
      requestElectronClerk();
    }
  }, [publishableKey, state.status]);

  if (publishableKey === null || state.status === "ready" || fallback === "default") {
    return children;
  }
  return null;
}
