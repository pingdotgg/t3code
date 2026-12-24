import { describe, expect, it } from "vite-plus/test";

import { isMuseBridgeInstance } from "./providerClients.ts";

describe("isMuseBridgeInstance", () => {
  it("matches only the non-coding Muse agentBridge instance and not Muse Code", () => {
    expect(isMuseBridgeInstance("agentBridge", "Muse")).toBe(true);
    expect(isMuseBridgeInstance("agentBridge", " muse ")).toBe(true);
    expect(isMuseBridgeInstance("agentBridge", "Grok Bot")).toBe(false);
    expect(isMuseBridgeInstance("muse", "Muse")).toBe(false);
    expect(isMuseBridgeInstance("muse", "Muse Code")).toBe(false);
  });
});
