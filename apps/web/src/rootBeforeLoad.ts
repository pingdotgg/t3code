import type { EnvironmentId } from "@t3tools/contracts";
import { redirect } from "@tanstack/react-router";

import {
  clearRememberedPrimaryEnvironment,
  readRememberedPrimaryForCurrentOrigin,
} from "./connection/platform";
import { isElectron } from "./env";
import {
  peekAuthenticatedServerAuthGateState,
  peekPairingTokenFromUrl,
  resolveInitialServerAuthGateState,
} from "./environments/primary";
import { GUEST_PAGE_PATH } from "./guestPage";
import { hasHostedPairingRequest, isHostedStaticApp } from "./hostedPairing";
import { getDesktopSnapShotBridge } from "./lib/desktopSnapShot";
import { shouldResumeSnapShotSetupOnStartup } from "./lib/snapShotSetupResume";
import { isLocalEnvironmentDisabled } from "./localEnvironment";
import { configureClientTracing } from "./observability/clientTracing";
import { appAtomRegistry } from "./rpc/atomRegistry";
import {
  clearEnvironmentCache,
  rememberedPrimaryAtom,
  waitForInitialConnectionDials,
} from "./state/shell";

// Confirming a hosted pairing link strips its token from the URL, which reloads the routes; the
// page must stay on its result instead of falling through to the hosted app.
let hostedPairingPageOpened = false;

const UNCONFIRMED_ROUTE_IDS = new Set([
  "/_chat/",
  "/_chat/draft/$draftId",
  "/_chat/$environmentId/$threadId",
  "/_chat/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUnconfirmedRouteAllowed(
  leafMatch: { readonly routeId: unknown; readonly params?: unknown } | undefined,
  rememberedPrimaryId: string,
): boolean {
  if (
    !leafMatch ||
    typeof leafMatch.routeId !== "string" ||
    !UNCONFIRMED_ROUTE_IDS.has(leafMatch.routeId)
  ) {
    return false;
  }
  if (leafMatch.routeId !== "/_chat/$environmentId/$threadId") return true;
  const envId =
    leafMatch.params && typeof leafMatch.params === "object" && "environmentId" in leafMatch.params
      ? leafMatch.params.environmentId
      : undefined;
  return typeof envId === "string" && (UUID_RE.test(envId) || envId === rememberedPrimaryId);
}

export async function clearRejectedPrimaryCache(): Promise<void> {
  const remembered = readRememberedPrimaryForCurrentOrigin();
  clearRememberedPrimaryEnvironment();
  appAtomRegistry.set(rememberedPrimaryAtom, null);
  if (remembered !== null) await clearEnvironmentCache(remembered.environmentId);
}

type PrimaryAuthGateState = Awaited<ReturnType<typeof resolveInitialServerAuthGateState>>;

type RootAuthGateState =
  | PrimaryAuthGateState
  | { readonly status: "guest" }
  | { readonly status: "hosted-pairing" }
  | { readonly status: "hosted-static" }
  | { readonly status: "unconfirmed"; readonly primaryEnvironmentId: EnvironmentId };

type RootBeforeLoadResult = {
  readonly authGateState: RootAuthGateState;
  readonly authConfirmation?: Promise<PrimaryAuthGateState>;
};

export async function rootBeforeLoad({
  location,
  matches,
}: {
  readonly location: { readonly pathname: string };
  readonly matches: ReadonlyArray<{
    readonly routeId: unknown;
    readonly params?: unknown;
  }>;
}): Promise<RootBeforeLoadResult> {
  if (location.pathname !== "/pair") hostedPairingPageOpened = false;
  // Guest links open on the owner's tunnel host in a browser with no T3 session, and must
  // not trigger pairing or an environment connection.
  if (location.pathname === GUEST_PAGE_PATH) {
    return { authGateState: { status: "guest" } as const };
  }

  if (
    location.pathname === "/pair" &&
    (hostedPairingPageOpened || hasHostedPairingRequest(new URL(window.location.href)))
  ) {
    hostedPairingPageOpened = true;
    return { authGateState: { status: "hosted-pairing" } as const };
  }

  if (isLocalEnvironmentDisabled() || isHostedStaticApp(new URL(window.location.href))) {
    return { authGateState: { status: "hosted-static" } as const };
  }

  const rememberedPrimary =
    !isElectron && peekPairingTokenFromUrl() === null && !peekAuthenticatedServerAuthGateState()
      ? readRememberedPrimaryForCurrentOrigin()
      : null;
  let authConfirmation: ReturnType<typeof resolveInitialServerAuthGateState> | null = null;
  if (
    rememberedPrimary !== null &&
    isUnconfirmedRouteAllowed(matches.at(-1), rememberedPrimary.environmentId)
  ) {
    authConfirmation = resolveInitialServerAuthGateState();
    void authConfirmation.catch(() => undefined);
    const first = await Promise.race([
      waitForInitialConnectionDials().then(() => "dials" as const),
      authConfirmation.then(
        () => "session" as const,
        () => "session" as const,
      ),
    ]);
    if (first === "dials") {
      return {
        authGateState: {
          status: "unconfirmed",
          primaryEnvironmentId: rememberedPrimary.environmentId,
        } as const,
        authConfirmation,
      };
    }
  }

  const authGateState = await (authConfirmation ?? resolveInitialServerAuthGateState());
  if (authGateState.status === "authenticated") {
    // Idempotent, so every navigation can ask for it.
    void configureClientTracing();
  } else {
    await clearRejectedPrimaryCache();
  }
  if (
    authGateState.status === "authenticated" &&
    getDesktopSnapShotBridge() &&
    shouldResumeSnapShotSetupOnStartup() &&
    location.pathname !== "/settings/snap-shot"
  ) {
    throw redirect({ to: "/settings/snap-shot", replace: true });
  }
  return { authGateState };
}
