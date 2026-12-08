import { describe, expect, it } from "vite-plus/test";

import { selectCopiedServerSettings, uniqueProfileId } from "./DesktopProfiles.ts";

const source = {
  providerInstances: { claude: {} },
  secretProviders: { vault: {} },
  defaultRuntimeMode: "approval-required",
  defaultModelSelection: { provider: "claude" },
  mcpServers: { linear: {} },
  defaultTheme: "nord",
  projectSettingsOverrides: { "project-1": {} },
  environmentName: "Work laptop",
};

describe("selectCopiedServerSettings", () => {
  it("keeps provider accounts even when starting from scratch", () => {
    expect(selectCopiedServerSettings(source, new Set())).toEqual({
      providerInstances: { claude: {} },
      secretProviders: { vault: {} },
    });
  });

  it("copies only the chosen sections and never another profile's projects or identity", () => {
    expect(selectCopiedServerSettings(source, new Set(["rules", "mcp"]))).toEqual({
      providerInstances: { claude: {} },
      secretProviders: { vault: {} },
      defaultRuntimeMode: "approval-required",
      mcpServers: { linear: {} },
    });
  });
});

describe("uniqueProfileId", () => {
  it("never reuses the default profile's id or a taken one", () => {
    expect(uniqueProfileId("Clientes Ñandú", new Set())).toBe("clientes-nandu");
    expect(uniqueProfileId("Default", new Set())).toBe("profile");
    expect(uniqueProfileId("Trabajo", new Set(["trabajo", "trabajo-2"]))).toBe("trabajo-3");
  });
});
