import { describe, expect, it } from "vite-plus/test";

import { oauthCallbackUrl } from "./oauthCallback.ts";

describe("pasted OAuth callback", () => {
  const redirect = "http://127.0.0.1:50123/callback/abc";
  const callback = `${redirect}?code=c1&state=s1`;

  it("accepts the address with Meta's trailing #_=_ as the listener would receive it", () => {
    expect(oauthCallbackUrl(`${callback}#_=_`, redirect, "s1").href).toBe(callback);
  });

  it("still rejects any other fragment and a mismatched state", () => {
    expect(() => oauthCallbackUrl(`${callback}#_=_&extra`, redirect, "s1")).toThrow();
    expect(() => oauthCallbackUrl(`${callback}#_=_`, redirect, "other")).toThrow();
  });
});
