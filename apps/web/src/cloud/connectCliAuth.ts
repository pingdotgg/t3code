import {
  buildConnectOAuthAuthorizeUrl,
  connectLoopbackRedirectUri,
  CONNECT_CLI_OAUTH_CLIENT_ID,
  CONNECT_OAUTH_SCOPES,
  type ConnectAuthorizeRequest,
} from "@t3tools/shared/connectAuth";

import { isHostedStaticApp } from "../hostedPairing";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

export function connectCliAuthRoutesEnabled(): boolean {
  return isHostedStaticApp() && hasCloudPublicConfig();
}

export function buildConnectCliAuthorizeUrl(request: ConnectAuthorizeRequest): string | null {
  const { relayUrl } = resolveCloudPublicConfig();
  if (relayUrl === null) return null;
  return buildConnectOAuthAuthorizeUrl({
    relayUrl,
    clientId: CONNECT_CLI_OAUTH_CLIENT_ID,
    redirectUri: connectLoopbackRedirectUri(request.loopbackPort),
    scopes: CONNECT_OAUTH_SCOPES,
    state: request.state,
    challenge: request.challenge,
  });
}
