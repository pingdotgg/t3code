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

let loadedElectronManagedAuthShell: ElectronManagedAuthShellComponent | null = null;
let electronManagedAuthShellPromise: Promise<ElectronManagedAuthShellComponent | null> | null =
  null;
let electronClerkRequested = false;
let electronClerkActive = false;
let observedElectronClerkAccount: string | null | undefined = undefined;
let pendingElectronClerkSignInAccount: string | null = null;
let electronClerkBridgeOwner: symbol | null = null;
let electronClerkBridgeSnapshot: ElectronClerkBridgeSnapshot | null = null;
let nextSidebarAvatarHostId = 0;
let electronSidebarAvatarHosts: ReadonlyArray<ElectronSidebarAvatarHostEntry> = [];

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

function ensureElectronManagedAuthShellLoaded(): Promise<ElectronManagedAuthShellComponent | null> {
  if (loadedElectronManagedAuthShell !== null) {
    return Promise.resolve(loadedElectronManagedAuthShell);
  }
  if (electronManagedAuthShellPromise === null) {
    electronManagedAuthShellPromise = import("./ElectronManagedAuthShell")
      .then((module) => {
        loadedElectronManagedAuthShell = module.default;
        electronClerkActive = true;
        notifyElectronClerkListeners();
        return module.default;
      })
      .catch(() => {
        electronManagedAuthShellPromise = null;
        return null;
      });
  }
  return electronManagedAuthShellPromise;
}

function requestElectronClerk(): void {
  const changed = !electronClerkRequested || !electronClerkActive;
  electronClerkRequested = true;
  electronClerkActive = true;
  void ensureElectronManagedAuthShellLoaded();
  if (changed) {
    notifyElectronClerkListeners();
  }
}

const readElectronClerkRequested = () => electronClerkRequested;
const readElectronClerkActive = () => electronClerkActive;
const readElectronClerkShellLoaded = () => loadedElectronManagedAuthShell !== null;
const readElectronClerkBridgeReady = () => electronClerkBridgeSnapshot !== null;
const readElectronSidebarAvatarHosts = () => electronSidebarAvatarHosts;
const EMPTY_AVATAR_HOSTS: ReadonlyArray<ElectronSidebarAvatarHostEntry> = [];
const getEmptyAvatarHosts = () => EMPTY_AVATAR_HOSTS;
const getFalse = () => false;

function getDeferredElectronPublishableKey(): string | null {
  return isElectron && clerkPublishableKey && hasCloudPublicConfig() ? clerkPublishableKey : null;
}

export function readElectronClerkBridgeSnapshot(): ElectronClerkBridgeSnapshot | null {
  return electronClerkBridgeSnapshot;
}

/** Publishes Clerk state from the permanent sibling shell to Electron Clerk consumers. */
export function publishElectronClerkBridgeSnapshot(
  owner: symbol,
  next: ElectronClerkBridgeSnapshot,
): void {
  if (electronClerkBridgeOwner !== null && electronClerkBridgeOwner !== owner) return;
  electronClerkBridgeOwner = owner;
  const previous = electronClerkBridgeSnapshot;
  if (
    previous !== null &&
    previous.clerk === next.clerk &&
    previous.clerkStatus === next.clerkStatus &&
    sameAuthSnapshot(previous.defaultAuth, next.defaultAuth) &&
    sameAuthSnapshot(previous.includePendingAuth, next.includePendingAuth)
  ) {
    return;
  }
  const becameReady = previous === null;
  electronClerkBridgeSnapshot = next;
  if (becameReady) {
    notifyElectronClerkListeners();
  }
  notifyElectronClerkBridgeListeners();
}

/** Releases bridge ownership when the permanent Electron Clerk shell unmounts. */
export function releaseElectronClerkBridgeOwner(owner: symbol): void {
  if (electronClerkBridgeOwner !== owner) return;
  electronClerkBridgeOwner = null;
  if (electronClerkBridgeSnapshot !== null) {
    electronClerkBridgeSnapshot = null;
    notifyElectronClerkListeners();
    notifyElectronClerkBridgeListeners();
  }
}

/** Registers a DOM slot so the sibling Electron Clerk shell can portal Clerk's UserButton into it. */
export function registerElectronSidebarAvatarHost(element: HTMLElement): () => void {
  const id = `electron-sidebar-avatar-host-${++nextSidebarAvatarHostId}`;
  electronSidebarAvatarHosts = [...electronSidebarAvatarHosts, { id, element }];
  notifyElectronSidebarAvatarListeners();
  return () => {
    electronSidebarAvatarHosts = electronSidebarAvatarHosts.filter((entry) => entry.id !== id);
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

/** True when this Electron profile previously had an active Clerk session. */
export function hasRememberedElectronClerkSession(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(ELECTRON_CLERK_SESSION_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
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
  electronClerkRequested = true;
  electronClerkActive = true;
  await ensureElectronManagedAuthShellLoaded();
}

/** Records Clerk's loaded account state so lazily mounted onboarding never misses a fresh sign-in. */
export function recordElectronClerkLoadedAuthState(account: string | null): void {
  if (account === observedElectronClerkAccount) return;
  const previous = observedElectronClerkAccount;
  observedElectronClerkAccount = account;
  if (previous !== undefined && account !== null) {
    pendingElectronClerkSignInAccount = account;
  } else if (account === null) {
    pendingElectronClerkSignInAccount = null;
  }
}

/** Pure render-safe check for a fresh Electron sign-in observed before onboarding mounted. */
export function peekPendingElectronClerkSignInAccount(account: string | null): boolean {
  return account !== null && pendingElectronClerkSignInAccount === account;
}

/** Clears the one-shot fresh Electron sign-in marker after ConnectOnboardingDialog handles it. */
export function clearPendingElectronClerkSignInAccount(account: string | null): void {
  if (account === null || pendingElectronClerkSignInAccount !== account) return;
  pendingElectronClerkSignInAccount = null;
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

function LoadedElectronManagedAuthShell({ publishableKey }: { readonly publishableKey: string }) {
  if (loadedElectronManagedAuthShell === null) return null;
  const Shell = loadedElectronManagedAuthShell;
  return <Shell publishableKey={publishableKey} />;
}

/**
 * Mounts one permanent sibling Electron Clerk + managed-relay host once activated so mid-session
 * Clerk loads never wrap or remount RootRouteBranch and local-only idle sessions load 0 Clerk bytes.
 */
export function DeferredElectronAuthHost() {
  const publishableKey = getDeferredElectronPublishableKey();
  const requested = useSyncExternalStore(
    subscribeElectronClerkState,
    readElectronClerkRequested,
    getFalse,
  );
  const shellLoaded = useSyncExternalStore(
    subscribeElectronClerkState,
    readElectronClerkShellLoaded,
    getFalse,
  );
  const hasRelayEnvironment = useAtomValue(hasRelayEnvironmentAtom);
  const shouldActivate =
    publishableKey !== null &&
    (requested || hasRelayEnvironment || hasRememberedElectronClerkSession());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the single shared Electron Clerk shell immediately when activated by a saved session, relay environment, or Clerk-consuming surface
  useEffect(() => {
    if (shouldActivate && !shellLoaded) {
      requestElectronClerk();
    }
  }, [shouldActivate, shellLoaded]);

  if (publishableKey === null || !shellLoaded) {
    return null;
  }

  return <LoadedElectronManagedAuthShell publishableKey={publishableKey} />;
}

/**
 * Gates Clerk-consuming routes and dialogs on Electron until the single permanent sibling
 * DeferredElectronAuthHost mounts ClerkProvider and publishes its live bridge snapshot.
 */
export function ElectronClerkBoundary({ children }: { readonly children: ReactNode }) {
  const publishableKey = getDeferredElectronPublishableKey();
  const bridgeReady = useSyncExternalStore(
    subscribeElectronClerkState,
    readElectronClerkBridgeReady,
    getFalse,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- activates the single permanent sibling Electron Clerk host when an on-demand Clerk surface mounts
  useEffect(() => {
    if (publishableKey !== null && !bridgeReady) {
      requestElectronClerk();
    }
  }, [publishableKey, bridgeReady]);

  if (publishableKey === null) return children;
  if (!bridgeReady) return null;
  return children;
}
