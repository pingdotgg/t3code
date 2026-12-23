import { describe, expect, it } from "vite-plus/test";

import { parseTanStackSourceAuthStatus } from "./tanStackSourceAuthStatus.ts";
import { effectiveAccount } from "./TanStackSourceSourceControlProvider.ts";

// Captured from src 0.6.2.
const SIGNED_IN = `source.tanstack.com
  ✓ Logged in to source.tanstack.com account alice (/home/alice/.config/src/hosts.json)
  - Active account: true
  - Git operations protocol: https
  - Token: tsp_****************************************
  ✓ Logged in to source.tanstack.com account bob (/home/alice/.config/src/hosts.json)
  - Active account: false
  - Git operations protocol: https
  - Token: tsp_****************************************
`;

describe("parseTanStackSourceAuthStatus", () => {
  it("reads every login with its active flag, and never a token line", () => {
    const accounts = parseTanStackSourceAuthStatus(SIGNED_IN);
    expect(accounts).toEqual([
      {
        host: "source.tanstack.com",
        account: "alice",
        authenticated: true,
        active: true,
        error: null,
        environmentVariable: null,
      },
      {
        host: "source.tanstack.com",
        account: "bob",
        authenticated: true,
        active: false,
        error: null,
        environmentVariable: null,
      },
    ]);
    expect(effectiveAccount(accounts, undefined)?.account).toBe("alice");
    expect(effectiveAccount(accounts, "bob")?.account).toBe("bob");
    expect(effectiveAccount(accounts, "carol")?.account).toBe("alice");
  });
});
