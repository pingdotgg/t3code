import { describe, expect, it } from "vite-plus/test";

import { relayOwnsManagedEndpointZone, relayResourceNameForStage } from "./deploymentConfig.ts";

describe("relayOwnsManagedEndpointZone", () => {
  it("keeps the shared Cloudflare zone owned by production", () => {
    expect(relayOwnsManagedEndpointZone("prod")).toBe(true);
    expect(relayOwnsManagedEndpointZone("dev_julius")).toBe(false);
  });
});

describe("relayResourceNameForStage", () => {
  it("isolates production and personal stages", () => {
    expect(relayResourceNameForStage("t3-code-relay-traces", "prod")).toBe(
      "t3-code-relay-traces-prod",
    );
    expect(relayResourceNameForStage("t3-code-relay-traces", "dev_julius")).toBe(
      "t3-code-relay-traces-dev-julius",
    );
  });
});
