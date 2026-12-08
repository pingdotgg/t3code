import { describe, expect, it } from "vite-plus/test";

import {
  copiedSecretFileNames,
  selectCopiedServerSettings,
  uniqueProfileId,
} from "./DesktopProfiles.ts";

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

describe("copiedSecretFileNames", () => {
  it("copies the secrets copied settings reference, never this install's identity", () => {
    const files = [
      "provider-env-claude-ANTHROPIC_API_KEY.bin",
      "mcp-env-bGluZWFy-env-VE9LRU4.bin",
      "simlock-device-host-mac-token.bin",
      "server-signing-key.bin",
      "cloud-link-ed25519-key-pair.bin",
      "provider-env-claude-ANTHROPIC_API_KEY.bin.tmp",
    ];
    expect(copiedSecretFileNames(files, ["providerInstances", "easDeviceHosts"])).toEqual([
      "provider-env-claude-ANTHROPIC_API_KEY.bin",
    ]);
    expect(copiedSecretFileNames(files, ["mcpServers", "simlockDeviceHosts"])).toEqual([
      "mcp-env-bGluZWFy-env-VE9LRU4.bin",
      "simlock-device-host-mac-token.bin",
    ]);
  });
});

describe("uniqueProfileId", () => {
  it("never reuses the default profile's id or a taken one", () => {
    expect(uniqueProfileId("Clientes Ñandú", new Set())).toBe("clientes-nandu");
    expect(uniqueProfileId("Default", new Set())).toBe("profile");
    expect(uniqueProfileId("Trabajo", new Set(["trabajo", "trabajo-2"]))).toBe("trabajo-3");
  });
});
