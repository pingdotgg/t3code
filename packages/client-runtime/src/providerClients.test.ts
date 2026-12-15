import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { providerClientLabel } from "./providerClients.ts";

describe("providerClientLabel", () => {
  it("returns the registered client label for active drivers", () => {
    expect(providerClientLabel(ProviderDriverKind.make("claudeAgent"))).toBe("Claude");
    expect(providerClientLabel(ProviderDriverKind.make("codex"))).toBe("Codex");
    expect(providerClientLabel(ProviderDriverKind.make("cursor"))).toBe("Grok Build");
  });

  it("returns Grok for the retired grok driver used by CLIProxyAPI xai accounts", () => {
    expect(providerClientLabel(ProviderDriverKind.make("grok"))).toBe("Grok");
  });

  it("falls back to the raw driver slug for unknown drivers", () => {
    expect(providerClientLabel(ProviderDriverKind.make("customDriver"))).toBe("customDriver");
  });
});
