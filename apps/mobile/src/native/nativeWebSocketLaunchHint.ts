import {
  addressKeepsItsHost,
  credentialConnectionId,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";

/**
 * What the iOS app needs to open this socket at its next launch, before JS loads. It holds no
 * secret: `credential` names the connection catalog entry in the Keychain that holds the token.
 */
export interface LaunchHint {
  readonly url: string;
  readonly protocols: ReadonlyArray<string>;
  readonly environmentId: string;
  readonly scheme: "Bearer" | "DPoP";
  readonly credential: {
    readonly store: "credentials" | "remoteDpopTokens";
    readonly key: string;
  };
}

/**
 * The launch hint for a validated header socket, or null when it must not open early: only an
 * address that names its own host (TLS or loopback) may get a credential before the descriptor.
 */
export function launchHintFor(prepared: PreparedConnection, socketUrl: string): LaunchHint | null {
  const authorization = prepared.httpAuthorization;
  if (
    authorization === null ||
    !addressKeepsItsHost(prepared.httpBaseUrl) ||
    !addressKeepsItsHost(socketUrl.replace(/^ws/, "http"))
  ) {
    return null;
  }
  const scheme = authorization._tag === "Bearer" ? "Bearer" : "DPoP";
  const token = authorization._tag === "Bearer" ? authorization.token : authorization.accessToken;
  if (prepared.socketHeaders?.authorization !== `${scheme} ${token}`) return null;
  const credential =
    authorization._tag === "Dpop"
      ? authorization.directConnection !== undefined
        ? { store: "credentials" as const, key: authorization.directConnection.connectionId }
        : { store: "remoteDpopTokens" as const, key: prepared.environmentId }
      : prepared.target._tag === "BearerConnectionTarget"
        ? {
            store: "credentials" as const,
            key: credentialConnectionId(prepared.target.connectionId),
          }
        : null;
  if (credential === null) return null;
  return {
    url: socketUrl,
    protocols: [],
    environmentId: prepared.environmentId,
    scheme,
    credential,
  };
}

/** The hint as the native module stores it. */
export function launchHintJson(prepared: PreparedConnection, socketUrl: string): string | null {
  const hint = launchHintFor(prepared, socketUrl);
  return hint === null ? null : JSON.stringify(hint);
}
