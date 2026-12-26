type LoopbackHost = "127.0.0.1" | "localhost" | "[::1]";
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set<LoopbackHost>([
  "127.0.0.1",
  "localhost",
  "[::1]",
]);
const isLoopbackHost = (host: string): host is LoopbackHost => LOOPBACK_HOSTS.has(host);
const MAX_OAUTH_URL_LENGTH = 16_384;
const MAX_OAUTH_STATE_LENGTH = 2_048;

export interface McpLoopbackAuthorizationRequest {
  readonly redirectUri: string;
  readonly host: string;
  readonly hostname: LoopbackHost;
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
  if (value.length > MAX_OAUTH_URL_LENGTH) return undefined;
  const url = URL.parse(value);
  if (
    !url ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) ||
    url.username ||
    url.password
  ) {
    return undefined;
  }
  const single = (key: string) => {
    const values = url.searchParams.getAll(key);
    return values.length === 1 && values[0] ? values[0] : undefined;
  };
  const state = single("state");
  const redirectUri = single("redirect_uri");
  if (
    single("response_type") !== "code" ||
    !state ||
    state.length > MAX_OAUTH_STATE_LENGTH ||
    !redirectUri ||
    redirectUri.length > MAX_OAUTH_URL_LENGTH
  ) {
    return undefined;
  }
  const redirect = URL.parse(redirectUri);
  if (
    !redirect ||
    redirect.protocol !== "http:" ||
    !isLoopbackHost(redirect.hostname) ||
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
