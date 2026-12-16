const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_OAUTH_URL_LENGTH = 16_384;
const MAX_OAUTH_STATE_LENGTH = 2_048;

export interface McpLoopbackAuthorizationRequest {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly host: string;
  readonly hostname: "127.0.0.1" | "localhost" | "[::1]";
  readonly port: number;
  readonly state: string;
}

/**
 * Parses an MCP OAuth authorization URL whose callback targets an unprivileged loopback listener,
 * or returns undefined when the sign-in does not use one.
 */
export function parseMcpLoopbackAuthorizationRequest(
  value: string,
): McpLoopbackAuthorizationRequest | undefined {
  if (value.length > MAX_OAUTH_URL_LENGTH || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) ||
    url.username ||
    url.password
  ) {
    return undefined;
  }
  const single = (key: string) => {
    const values = url.searchParams.getAll(key);
    return values.length === 1 && values[0] ? values[0] : undefined;
  };
  if (single("response_type") !== "code") return undefined;
  const state = single("state");
  const redirectUri = single("redirect_uri");
  if (
    state === undefined ||
    state.length > MAX_OAUTH_STATE_LENGTH ||
    redirectUri === undefined ||
    redirectUri.length > MAX_OAUTH_URL_LENGTH ||
    !URL.canParse(redirectUri)
  ) {
    return undefined;
  }
  const redirect = new URL(redirectUri);
  if (
    redirect.protocol !== "http:" ||
    (redirect.hostname !== "127.0.0.1" &&
      redirect.hostname !== "localhost" &&
      redirect.hostname !== "[::1]") ||
    redirect.username ||
    redirect.password ||
    redirect.search ||
    redirect.hash ||
    !/^[1-9]\d{0,4}$/u.test(redirect.port)
  ) {
    return undefined;
  }
  const port = Number(redirect.port);
  if (port < 1024 || port > 65_535) return undefined;
  return {
    authorizationUrl: url.toString(),
    redirectUri: redirect.toString(),
    host: redirect.host,
    hostname: redirect.hostname,
    port,
    state,
  };
}

/**
 * The address an OAuth sign-in sent the browser back to, as the user pasted it,
 * if it answers this sign-in: the redirect's own address, its one state, and
 * one code or one error. Throws otherwise.
 */
export function oauthCallbackUrl(value: string, redirectUri: string, state: string) {
  const expected = new URL(redirectUri);
  const callback = pastedUrl(value, expected.protocol);
  const states = callback.searchParams.getAll("state");
  const codes = callback.searchParams.getAll("code");
  const errors = callback.searchParams.getAll("error");
  if (
    value.length > MAX_OAUTH_URL_LENGTH ||
    callback.origin !== expected.origin ||
    callback.pathname !== expected.pathname ||
    callback.username ||
    callback.password ||
    callback.hash ||
    states.length !== 1 ||
    states[0] !== state ||
    !(
      (codes.length === 1 && Boolean(codes[0]) && errors.length === 0) ||
      (errors.length === 1 && Boolean(errors[0]) && codes.length === 0)
    )
  )
    throw new Error("This redirect URL does not belong to the current sign-in.");
  return callback;
}

/** A URL copied from an address bar, which can hide its `http://`. Throws if it isn't one. */
export function pastedUrl(value: string, protocol = "http:") {
  const pasted = value.trim();
  return new URL(/^[a-z][a-z\d+.-]*:\/\//iu.test(pasted) ? pasted : `${protocol}//${pasted}`);
}
