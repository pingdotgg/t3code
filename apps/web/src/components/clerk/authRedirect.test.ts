import { describe, expect, it } from "vite-plus/test";

import {
  desktopSignInCallbackUrl,
  readDesktopSignInRequest,
  readSignInReturnHref,
  samlSignInUrl,
  signInPageHref,
  withoutProviderParams,
} from "./authRedirect";

const ORIGIN = "https://app.example.test";
const signInPage = (returnTo: string) => new URL(signInPageHref(returnTo), ORIGIN);

describe("sign-in return page", () => {
  it("comes back to the exact page, including its fragment", () => {
    const href = `${ORIGIN}/connect#state=a&challenge=b&port=1`;
    expect(readSignInReturnHref(signInPage(href))).toBe(href);
  });

  it.each(["https://evil.test/", "//evil.test/", "javascript:alert(1)", "", `${ORIGIN}/sign-in`])(
    "goes home instead of to %s",
    (returnTo) => {
      expect(readSignInReturnHref(signInPage(returnTo)).replace(`${ORIGIN}/`, "/")).toBe("/");
    },
  );
});

it("keeps an OAuth request's signed query across a refused provider", () => {
  const signed = "client_id=cli&scope=openid+profile&sig=abc%3D";
  const page = `${ORIGIN}/sign-in?${signed}&provider=acme&error=access_denied&error_description=No#return=x`;
  expect(withoutProviderParams(new URL(page)).href).toBe(`${ORIGIN}/sign-in?${signed}`);
});

describe("SAML sign-in", () => {
  const CLOUD = "https://cloud.example.test";
  const login = (page: string) => new URL(samlSignInUrl(CLOUD, "acme", new URL(page)));

  it("comes back to the page it left", () => {
    const page = `${ORIGIN}/sign-in?client_id=electron&state=s`;
    const url = login(page);
    expect(url.origin + url.pathname).toBe(`${CLOUD}/v1/auth/saml/acme/login`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ returnTo: page, errorReturnTo: page });
  });

  it("goes on with an OAuth request, without asking for another sign-in", () => {
    const page = `${ORIGIN}/sign-in?client_id=cli&scope=openid+profile&prompt=login+consent&exp=1&ba_iat=2&ba_param=scope&sig=abc`;
    const { searchParams } = login(page);
    expect(searchParams.get("returnTo")).toBe(
      `${CLOUD}/api/auth/oauth2/authorize?client_id=cli&scope=openid+profile&prompt=consent`,
    );
    expect(searchParams.get("errorReturnTo")).toBe(page);
    expect(login(`${ORIGIN}/sign-in?prompt=login&sig=abc`).searchParams.get("returnTo")).toBe(
      `${CLOUD}/api/auth/oauth2/authorize`,
    );
  });
});

describe("desktop sign-in request", () => {
  const page = (scheme: string) =>
    new URL(
      `${ORIGIN}/sign-in?client_id=electron&scheme=${scheme}&state=state-1&code_challenge=challenge-1`,
    );

  it("hands the code to the app that asked", () => {
    const request = readDesktopSignInRequest(page("cabricode-dev"));
    expect(request?.query).toEqual({
      client_id: "electron",
      state: "state-1",
      code_challenge: "challenge-1",
    });
    const callback = new URL(desktopSignInCallbackUrl(request!, "code-1"));
    expect(callback.protocol).toBe("cabricode-dev:");
    const token = callback.hash.replace("#token=", "").replaceAll("-", "+").replaceAll("_", "/");
    expect(JSON.parse(atob(token))).toEqual({ identifier: "code-1", state: "state-1" });
  });

  it.each(["https", "other-app", ""])("refuses to send a code to the scheme %j", (scheme) => {
    expect(readDesktopSignInRequest(page(scheme))).toBeNull();
  });
});
