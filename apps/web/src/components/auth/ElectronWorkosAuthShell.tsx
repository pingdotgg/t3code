import { AuthKitProvider, useAuth } from "@workos/authkit-electron/react";
import type { ReactNode } from "react";

import { WrapperAuthProvider, type WrapperAuthUser } from "./WrapperAuthContext";

function normalizeUser(user: ReturnType<typeof useAuth>["user"]): WrapperAuthUser | null {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName ?? null,
    lastName: user.lastName ?? null,
    profilePictureUrl: user.profilePictureUrl ?? null,
  };
}

function formatElectronAuthError(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/^\[authkit-electron\]\s*signIn failed:\s*/i, "").trim();
  return cleaned.length > 0 ? cleaned : null;
}

function ElectronWorkosAuthBridge({ children }: { readonly children: ReactNode }) {
  const { isLoading, user, error, signIn, signOut, getAccessToken } = useAuth();
  const normalizedUser = normalizeUser(user);

  return (
    <WrapperAuthProvider
      value={{
        isConfigured: true,
        isLoaded: !isLoading,
        isSignedIn: normalizedUser !== null,
        user: normalizedUser,
        userId: normalizedUser?.id ?? null,
        error: formatElectronAuthError(error?.message),
        signIn: async () => {
          try {
            await signIn();
          } catch (cause) {
            const message = cause instanceof Error ? formatElectronAuthError(cause.message) : null;
            if (message && cause instanceof Error && message !== cause.message) {
              throw new Error(message, { cause });
            }
            throw cause;
          }
        },
        signOut: () => signOut(),
        getAccessToken: () => getAccessToken(),
      }}
    >
      {children}
    </WrapperAuthProvider>
  );
}

/** Lazy-loaded inside Electron so unconfigured local builds skip WorkOS auth. */
export default function ElectronWorkosAuthShell({
  children,
}: {
  readonly clientId: string;
  readonly children: ReactNode;
}) {
  return (
    <AuthKitProvider>
      <ElectronWorkosAuthBridge>{children}</ElectronWorkosAuthBridge>
    </AuthKitProvider>
  );
}
