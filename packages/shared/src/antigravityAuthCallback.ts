/** Where `agy acp --login` sends Google; the page shows a code the user pastes back. */
const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";

export function antigravityAuthorizationRequest(
  authorizationUrl: string,
  kind: "loopback" | "code" = "loopback",
) {
  const invalid = () => new Error("Antigravity returned an invalid Google sign-in URL.");
  if (authorizationUrl.length > 16_384 || /\s/.test(authorizationUrl)) throw invalid();
  const url = URL.parse(authorizationUrl);
  if (
    !url ||
    url.origin !== "https://accounts.google.com" ||
    url.pathname !== (kind === "loopback" ? "/o/oauth2/v2/auth" : "/o/oauth2/auth") ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw invalid();
  }
  const single = (name: string) => {
    const values = url.searchParams.getAll(name);
    return values.length === 1 ? values[0] : undefined;
  };
  const state = single("state");
  const redirectUri = single("redirect_uri");
  if (
    !state ||
    state.length > 512 ||
    /\s/.test(state) ||
    single("response_type") !== "code" ||
    !redirectUri
  ) {
    throw invalid();
  }
  if (kind === "code") {
    if (redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI) throw invalid();
    return { authorizationUrl, redirectUri, state };
  }
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(redirectUri)) throw invalid();
  const redirect = URL.parse(redirectUri);
  if (!redirect || Number(redirect.port) < 1_024) throw invalid();
  return { authorizationUrl, redirectUri, state };
}

export function antigravityCallbackUrl(value: string, redirectUri: string, state: string) {
  if (value.length > 16_384) throw new Error("The sign-in response URL is too long.");
  const callback = URL.parse(value);
  if (!callback) throw new Error("Paste the complete redirect URL from the Google sign-in page.");
  const expected = new URL(redirectUri);
  const states = callback.searchParams.getAll("state");
  if (
    callback.protocol !== "http:" ||
    callback.hostname !== "127.0.0.1" ||
    callback.origin !== expected.origin ||
    callback.pathname !== expected.pathname ||
    callback.username ||
    callback.password ||
    callback.hash ||
    states.length !== 1 ||
    states[0] !== state
  ) {
    throw new Error("This redirect URL does not belong to the current sign-in.");
  }
  const codes = callback.searchParams.getAll("code");
  const errors = callback.searchParams.getAll("error");
  if (
    !(
      (codes.length === 1 && Boolean(codes[0]) && errors.length === 0) ||
      (errors.length === 1 && Boolean(errors[0]) && codes.length === 0)
    )
  ) {
    throw new Error("The redirect URL must contain one Google sign-in response.");
  }
  const issuers = callback.searchParams.getAll("iss");
  if (
    issuers.length > 1 ||
    (issuers.length === 1 && issuers[0] !== "https://accounts.google.com")
  ) {
    throw new Error("The redirect URL is not a Google sign-in response.");
  }
  return callback;
}
