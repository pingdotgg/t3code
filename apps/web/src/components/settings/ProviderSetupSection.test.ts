import { describe, expect, it } from "vite-plus/test";

import { antigravityEnterpriseSignInMoved } from "./ProviderSetupSection";

describe("antigravityEnterpriseSignInMoved", () => {
  it("prompts a Gemini Enterprise config on runtimes without the method", () => {
    expect(antigravityEnterpriseSignInMoved("oauth-business", "1.5.30")).toBe(true);
    expect(antigravityEnterpriseSignInMoved("oauth-business", "agy_acp_server_1.6.0")).toBe(true);
    // The managed runtime updates itself, so an unknown version may already lack it.
    expect(antigravityEnterpriseSignInMoved("oauth-business", null)).toBe(true);
  });

  it("leaves runtimes that still offer Gemini Enterprise sign-in alone", () => {
    expect(antigravityEnterpriseSignInMoved("oauth-business", "1.5.27")).toBe(false);
    expect(antigravityEnterpriseSignInMoved("oauth-business", "1.4.9")).toBe(false);
  });

  it("never prompts other sign-in methods", () => {
    expect(antigravityEnterpriseSignInMoved("oauth-personal", "1.5.30")).toBe(false);
    expect(antigravityEnterpriseSignInMoved(undefined, "1.5.30")).toBe(false);
  });
});
