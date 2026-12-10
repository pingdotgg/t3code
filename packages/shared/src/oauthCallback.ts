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
    value.length > 16_384 ||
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

export interface LoopbackOAuthAuthorizationRequest {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly redirectHost: "127.0.0.1" | "localhost";
  readonly port: number;
  readonly state: string;
}

/**
 * Validates an HTTPS OAuth authorization-code request whose `redirect_uri` targets an explicit
 * non-privileged loopback port (`1024..65535`). Throws otherwise.
 */
export function parseLoopbackOAuthAuthorizationUrl(
  value: string,
): LoopbackOAuthAuthorizationRequest {
  if (value.length > 16_384) throw new Error("Invalid provider sign-in request.");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("Invalid provider sign-in request.");
  }
  const single = (key: string) => {
    const values = url.searchParams.getAll(key);
    if (values.length !== 1 || !values[0]) throw new Error("Invalid provider sign-in request.");
    return values[0];
  };
  const state = single("state");
  const redirectUri = single("redirect_uri");
  const redirect = new URL(redirectUri);
  const port = redirect.port === "" ? Number.NaN : Number(redirect.port);
  if (
    single("response_type") !== "code" ||
    state.length > 512 ||
    /\s/.test(state) ||
    redirect.protocol !== "http:" ||
    (redirect.hostname !== "127.0.0.1" && redirect.hostname !== "localhost") ||
    !Number.isInteger(port) ||
    port < 1_024 ||
    port > 65_535 ||
    redirect.username ||
    redirect.password ||
    redirect.hash
  ) {
    throw new Error("Invalid provider sign-in request.");
  }
  return {
    authorizationUrl: url.toString(),
    redirectUri,
    redirectHost: redirect.hostname,
    port,
    state,
  };
}
