import { createContext, useContext, type ReactNode } from "react";

export interface WrapperAuthUser {
  readonly id: string;
  readonly email: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly profilePictureUrl: string | null;
}

export interface WrapperAuthState {
  readonly isConfigured: boolean;
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly user: WrapperAuthUser | null;
  readonly userId: string | null;
  readonly error: string | null;
  readonly signIn: () => Promise<void>;
  readonly signOut: () => Promise<void>;
  readonly getAccessToken: () => Promise<string | null>;
}

const DEFAULT_UNCONFIGURED_AUTH_STATE: WrapperAuthState = {
  isConfigured: false,
  isLoaded: true,
  isSignedIn: false,
  user: null,
  userId: null,
  error: null,
  signIn: async () => {},
  signOut: async () => {},
  getAccessToken: async () => null,
};

const WrapperAuthContext = createContext<WrapperAuthState>(DEFAULT_UNCONFIGURED_AUTH_STATE);

export function WrapperAuthProvider({
  value,
  children,
}: {
  readonly value: WrapperAuthState;
  readonly children: ReactNode;
}) {
  return <WrapperAuthContext.Provider value={value}>{children}</WrapperAuthContext.Provider>;
}

export function useWrapperAuth(): WrapperAuthState {
  return useContext(WrapperAuthContext);
}
