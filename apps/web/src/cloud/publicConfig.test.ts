import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, hasWorkosAuthConfig } from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("publicConfig", () => {
  it("reports WorkOS auth configured when VITE_WORKOS_CLIENT_ID is set", () => {
    vi.stubEnv("VITE_WORKOS_CLIENT_ID", "");
    expect(hasWorkosAuthConfig()).toBe(false);

    vi.stubEnv("VITE_WORKOS_CLIENT_ID", "client_01TESTWORKOS");
    expect(hasWorkosAuthConfig()).toBe(true);
  });

  it("keeps Clerk-backed T3 Connect disabled until Phase 3 WorkOS relay migration", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");

    expect(hasCloudPublicConfig()).toBe(false);
  });
});
