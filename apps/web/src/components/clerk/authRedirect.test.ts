import { describe, expect, it } from "vite-plus/test";

import {
  desktopSignInCallbackUrl,
  readDesktopSignInRequest,
  readSignInReturnHref,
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
