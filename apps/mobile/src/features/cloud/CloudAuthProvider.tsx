import { createContext, use, useSyncExternalStore, type ReactNode } from "react";

import { cloudAccountService, deactivateCloudRelayAccount } from "./cloudAccountService";
import {
  getOpenConnectAuthClient,
  type OpenConnectAccount,
  type OpenConnectAuthClient,
  type OpenConnectAuthState,
  type OpenConnectSignInResult,
} from "./openConnectAuthStore";

const defaultAuthStore = getOpenConnectAuthClient();

if (defaultAuthStore) {
  cloudAccountService.attach(defaultAuthStore);
  void defaultAuthStore.initialize();
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

const NOOP_SUBSCRIBE = () => () => {};
const UNCONFIGURED_AUTH_STATE: OpenConnectAuthState = {
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  account: null,
  discovery: null,
  discoveryError: null,
};
const readUnconfiguredState = () => UNCONFIGURED_AUTH_STATE;

const CloudAuthStoreContext = createContext<OpenConnectAuthClient | null>(defaultAuthStore);

export function CloudAuthProvider(props: {
  readonly children: ReactNode;
  readonly store?: OpenConnectAuthClient | null;
}) {
  const activeStore = props.store !== undefined ? props.store : defaultAuthStore;
  return <CloudAuthStoreContext value={activeStore}>{props.children}</CloudAuthStoreContext>;
}

const unconfiguredGetToken = () => Promise.resolve(null);
const unconfiguredFetchDiscovery = () =>
  Promise.reject(new Error("Cloud authentication is not configured."));
const unconfiguredSignIn = () =>
  Promise.reject(new Error("Cloud authentication is not configured."));
const unconfiguredSignOut = () => Promise.resolve();
const unconfiguredDeleteAccount = () =>
  Promise.reject(new Error("Cloud authentication is not configured."));
const unconfiguredRefreshProfile = () => Promise.resolve(null);

function useCloudAuthState(): {
  readonly authStore: OpenConnectAuthClient | null;
  readonly state: OpenConnectAuthState;
} {
  const authStore = use(CloudAuthStoreContext);
  const subscribe = authStore?.subscribe ?? NOOP_SUBSCRIBE;
  const getSnapshot = authStore?.getState ?? readUnconfiguredState;
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { authStore, state };
}

export function useCloudAuth(): {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly userId: string | null;
  readonly discovery: OpenConnectAuthState["discovery"];
  readonly discoveryError: string | null;
  readonly getToken: () => Promise<string | null>;
  readonly fetchDiscovery: OpenConnectAuthClient["fetchDiscovery"];
  readonly signIn: (options?: { readonly provider?: string }) => Promise<OpenConnectSignInResult>;
  readonly signOut: () => Promise<void>;
  readonly deleteAccount: () => Promise<void>;
  readonly refreshProfile: () => Promise<OpenConnectAccount | null>;
} {
  const { authStore, state } = useCloudAuthState();
  return {
    isLoaded: state.isLoaded,
    isSignedIn: state.isSignedIn,
    userId: state.userId,
    discovery: state.discovery,
    discoveryError: state.discoveryError,
    getToken: authStore?.getToken ?? unconfiguredGetToken,
    fetchDiscovery: authStore?.fetchDiscovery ?? unconfiguredFetchDiscovery,
    signIn: authStore?.signIn ?? unconfiguredSignIn,
    signOut: authStore?.signOut ?? unconfiguredSignOut,
    deleteAccount: authStore?.deleteAccount ?? unconfiguredDeleteAccount,
    refreshProfile: authStore?.refreshProfile ?? unconfiguredRefreshProfile,
  };
}

export function useCloudUser(): {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly user: OpenConnectAccount | null;
} {
  const { state } = useCloudAuthState();
  return {
    isLoaded: state.isLoaded,
    isSignedIn: state.isSignedIn,
    user: state.account,
  };
}
