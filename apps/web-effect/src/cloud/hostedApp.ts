import {
  buildConnectClerkAuthorizeUrl,
  connectLoopbackRedirectUri,
  CONNECT_OAUTH_SCOPES,
  DEFAULT_HOSTED_APP_URL,
  type ConnectAuthorizeRequest,
} from "@t3tools/shared/connectAuth";

import {
  clerkFrontendApiUrl,
  hasCloudPublicConfig,
  resolveCloudPublicConfig,
} from "./publicConfig.ts";

// apps/web/src/hostedPairing.ts isHostedStaticApp and src/cloud/connectCliAuth.ts: /connect and
// /approve-agent exist only on the hosted static app (app.t3.codes), never on a served build.

// Static reads: vite.config's `define` replaces only these exact expressions.
const trimmed = (value: string | undefined) => value?.trim() || "";

const originOf = (value: string) => {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
};

export function isHostedStaticApp(url?: URL): boolean {
  if (
    trimmed(import.meta.env.VITE_HTTP_URL as string | undefined) ||
    trimmed(import.meta.env.VITE_WS_URL as string | undefined)
  ) {
    return false;
  }
  const channel = trimmed(
    import.meta.env.VITE_HOSTED_APP_CHANNEL as string | undefined,
  ).toLowerCase();
  if (channel === "latest" || channel === "nightly") return true;
  if (url === undefined && typeof window === "undefined") return false;
  const hostedOrigin = originOf(
    trimmed(import.meta.env.VITE_HOSTED_APP_URL as string | undefined) || DEFAULT_HOSTED_APP_URL,
  );
  return hostedOrigin !== null && (url ?? new URL(window.location.href)).origin === hostedOrigin;
}

const cliOAuthClientId = () =>
  trimmed(import.meta.env.VITE_CLERK_CLI_OAUTH_CLIENT_ID as string | undefined) || null;

export function connectCliAuthRoutesEnabled(): boolean {
  return isHostedStaticApp() && hasCloudPublicConfig() && cliOAuthClientId() !== null;
}

export function approveAgentRouteEnabled(): boolean {
  return isHostedStaticApp() && hasCloudPublicConfig();
}

export function buildConnectCliClerkAuthorizeUrl(request: ConnectAuthorizeRequest): string | null {
  const config = resolveCloudPublicConfig();
  const clientId = cliOAuthClientId();
  if (config === null || clientId === null) return null;
  return buildConnectClerkAuthorizeUrl({
    authorizationEndpoint: `${clerkFrontendApiUrl(config)}/oauth/authorize`,
    clientId,
    redirectUri: connectLoopbackRedirectUri(request.loopbackPort),
    scopes: CONNECT_OAUTH_SCOPES,
    state: request.state,
    challenge: request.challenge,
  });
}
