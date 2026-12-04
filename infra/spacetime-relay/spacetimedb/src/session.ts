// Spacetime servers without clockworklabs/SpacetimeDB#6022 give each
// re-signed connection token a fresh `exp` that can renew forever, so the token
// is also dated by Clerk's `nbf`, which re-signing keeps. `sid` marks a Clerk session token;
// `client_id` appears only on OAuth access tokens.
const MAX_SESSION_TOKEN_AGE_SECONDS = 120n;

const micros = (seconds: unknown) =>
  typeof seconds === "number" ? BigInt(Math.floor(seconds)) * 1_000_000n : null;

export function isCurrentSession(
  claims: Readonly<Record<string, unknown>>,
  issuer: string,
  nowMicros: bigint,
) {
  const nbf = micros(claims["nbf"]);
  const exp = micros(claims["exp"]);
  return (
    claims["iss"] === issuer &&
    typeof claims["sid"] === "string" &&
    claims["client_id"] === undefined &&
    nbf !== null &&
    nbf + MAX_SESSION_TOKEN_AGE_SECONDS * 1_000_000n >= nowMicros &&
    exp !== null &&
    exp >= nowMicros
  );
}

// Whether a Clerk token's party is one `parties` (comma-separated) lists; any
// token when it lists none. An OAuth token's `client_id` decides over its `azp`.
// Clerk takes a session token's `azp` from the Origin header, which native apps
// don't send, so a session token without one passes.
export function isAuthorizedParty(
  claims: Readonly<Record<string, unknown>>,
  parties: string | undefined,
) {
  const allowed = (parties ?? "")
    .split(",")
    .map((party) => party.trim())
    .filter(Boolean);
  if (allowed.length === 0) return true;
  const party = claims["client_id"] ?? claims["azp"];
  if (party === undefined) return typeof claims["sid"] === "string";
  return typeof party === "string" && allowed.includes(party);
}
