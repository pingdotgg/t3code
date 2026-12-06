import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";

/**
 * What the iOS app needs to open this socket at its next launch, before JS loads. It holds no
 * secret: `credential` names the connection catalog entry in the Keychain that holds the token.
 */
export interface LaunchHint {
  readonly url: string;
  readonly protocols: ReadonlyArray<string>;
  readonly environmentId: string;
  readonly scheme: "DPoP";
  readonly credential: {
    readonly store: "credentials" | "remoteDpopTokens";
    readonly key: string;
  };
}

/**
 * Whether an address proves its host across network changes (TLS or loopback), so sending a
 * credential before checking the descriptor is safe.
 */
export function addressKeepsItsHost(httpOrWsUrl: string): boolean {
  try {
    const url = new URL(httpOrWsUrl);
    if (url.protocol === "https:" || url.protocol === "wss:") return true;
    if (url.protocol === "http:" || url.protocol === "ws:") {
      return isLocalLoopbackHost(url.hostname);
    }
    return false;
  } catch {
    return false;
  }
}

function isSafeEarlySocketUrl(socketUrl: string): boolean {
  try {
    const url = new URL(socketUrl);
    if (url.protocol === "wss:") return true;
    if (url.protocol === "ws:") return isLocalLoopbackHost(url.hostname);
    return false;
  } catch {
    return false;
  }
}

function authorizationHeader(
  headers: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (headers === undefined) return undefined;
  if (headers.authorization !== undefined) return headers.authorization;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization") return value;
  }
  return undefined;
}

/**
 * The launch hint for a validated header socket, or null when it must not open early: only
 * key-bound DPoP credentials on an address that names its own host (TLS or loopback) may open
 * before `GET /.well-known/t3/environment` verifies `environmentId`.
 */
export function launchHintFor(prepared: PreparedConnection, socketUrl: string): LaunchHint | null {
  const authorization = prepared.httpAuthorization;
  if (
    authorization === null ||
    authorization._tag !== "Dpop" ||
    !addressKeepsItsHost(prepared.httpBaseUrl) ||
    !isSafeEarlySocketUrl(socketUrl)
  ) {
    return null;
  }
  const scheme = "DPoP" as const;
  const token = authorization.accessToken;
  if (authorizationHeader(prepared.socketHeaders) !== `${scheme} ${token}`) return null;
  const credential =
    authorization.directConnection !== undefined
      ? { store: "credentials" as const, key: authorization.directConnection.connectionId }
      : { store: "remoteDpopTokens" as const, key: prepared.environmentId };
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
