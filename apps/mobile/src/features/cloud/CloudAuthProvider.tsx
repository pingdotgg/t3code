import { ClerkProvider, getClerkInstance, useAuth, useUser } from "@clerk/expo";
import { resourceCache } from "@clerk/expo/resource-cache";
import { tokenCache } from "@clerk/expo/token-cache";
import { useAtomValue } from "@effect/atom-react";
import type { ReactNode } from "react";

import { cloudAccountService, deactivateCloudRelayAccount } from "./cloudAccountService";
import { resolveAccountMode, resolveCloudPublicConfig } from "./publicConfig";
import { restoreTeamRelayAccount } from "./teamRelayAccountService";
import { teamRelayAccountAtom, teamRelayAccountLoadedAtom } from "./teamRelayAccountStore";
import { CloudAccountContext, type CloudAccountState } from "./useCloudAccount";

const accountMode = resolveAccountMode();
const cloudConfig = resolveCloudPublicConfig();
// Build-time constant: null when this build does not use Clerk.
const publishableKey = accountMode === "clerk" ? cloudConfig.clerk.publishableKey : null;

if (publishableKey) {
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription. Clerk
  // reads the resource cache only when this creates the singleton; without
  // it, a launch load that fails offline is never retried.
  cloudAccountService.attach(
    getClerkInstance({ publishableKey, __experimental_resourceCache: resourceCache }),
  );
} else if (accountMode === "team-relay") {
  void restoreTeamRelayAccount();
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

function ClerkCloudAccountBridge(props: { readonly children: ReactNode }) {
  const { isLoaded, isSignedIn, userId } = useAuth({ treatPendingAsSignedOut: false });
  const { user } = useUser();
  const value: CloudAccountState = {
    mode: "clerk",
    isLoaded,
    isSignedIn: isSignedIn === true,
    accountId: userId ?? null,
    displayLabel: user?.primaryEmailAddress?.emailAddress ?? null,
  };
  return <CloudAccountContext value={value}>{props.children}</CloudAccountContext>;
}

function TeamRelayCloudAccountBridge(props: { readonly children: ReactNode }) {
  const account = useAtomValue(teamRelayAccountAtom);
  const isLoaded = useAtomValue(teamRelayAccountLoadedAtom);
  const value: CloudAccountState = {
    mode: "team-relay",
    isLoaded,
    isSignedIn: account !== null,
    accountId: account?.personId ?? null,
    displayLabel: account?.displayName.trim() ? account.displayName : null,
  };
  return <CloudAccountContext value={value}>{props.children}</CloudAccountContext>;
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  if (publishableKey) {
    return (
      <ClerkProvider
        publishableKey={publishableKey}
        tokenCache={tokenCache}
        __experimental_resourceCache={resourceCache}
      >
        <ClerkCloudAccountBridge>{props.children}</ClerkCloudAccountBridge>
      </ClerkProvider>
    );
  }
  if (accountMode === "team-relay") {
    return <TeamRelayCloudAccountBridge>{props.children}</TeamRelayCloudAccountBridge>;
  }
  return props.children;
}
