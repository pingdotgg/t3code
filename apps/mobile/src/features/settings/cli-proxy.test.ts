import {
  ProviderDriverKind,
  SecretProviderId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  parseCliProxyAddresses,
  planCliProxyConnectionSave,
  supportsCliProxy,
  usesCliProxy,
  withCliProxySwitch,
} from "./cli-proxy";

const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const gemini = ProviderDriverKind.make("gemini");

describe("parseCliProxyAddresses", () => {
  it("splits on commas, trims, drops empties and keeps the order typed", () => {
    expect(
      parseCliProxyAddresses(" http://192.168.0.101:8317, https://nas.example.ts.net:8443 ,, "),
    ).toEqual({ addresses: ["http://192.168.0.101:8317", "https://nas.example.ts.net:8443"] });
    expect(parseCliProxyAddresses("   ")).toEqual({ addresses: [] });
  });

  it.each([
    "ftp://proxy.example.test",
    "proxy.example.test:8317",
    "http://user:secret@proxy.example.test",
    "http://proxy.example.test/api",
  ])("rejects the malformed address %s and names it", (address) => {
    const result = parseCliProxyAddresses(`http://good.test, ${address}`);
    expect(result).toEqual({ error: expect.stringContaining(address) });
  });

  it("accepts a trailing slash or /v1 and reports more than four", () => {
    expect(parseCliProxyAddresses("http://a.test/, http://b.test/v1")).toEqual({
      addresses: ["http://a.test", "http://b.test"],
    });
    const five = Array.from({ length: 5 }, (_, index) => `http://host${index}.test`).join(", ");
    expect(parseCliProxyAddresses(five)).toEqual({ error: expect.any(String) });
  });
});

describe("planCliProxyConnectionSave", () => {
  const saved = {
    addresses: ["https://proxy.example.test"],
    apiKey: "••••••",
  };

  it("sends a typed key and keeps a saved one when the addresses only shrink or reorder", () => {
    expect(
      planCliProxyConnectionSave({
        current: saved,
        addressesText: "https://proxy.example.test",
        keyDraft: "",
      }),
    ).toEqual({ connection: { addresses: ["https://proxy.example.test"], apiKey: "••••••" } });
    expect(
      planCliProxyConnectionSave({
        current: { addresses: ["https://a.test", "https://b.test"], apiKey: "••••••" },
        addressesText: "https://b.test, https://a.test",
        keyDraft: "",
      }),
    ).toEqual({
      connection: { addresses: ["https://b.test", "https://a.test"], apiKey: "••••••" },
    });
    expect(
      planCliProxyConnectionSave({
        current: saved,
        addressesText: "https://proxy.example.test",
        keyDraft: "  new-key  ",
      }),
    ).toEqual({ connection: { addresses: ["https://proxy.example.test"], apiKey: "new-key" } });
  });

  it("refuses a new address without a key instead of letting the server clear the saved one", () => {
    expect(
      planCliProxyConnectionSave({
        current: saved,
        addressesText: "https://proxy.example.test, https://other.test",
        keyDraft: "",
      }),
    ).toEqual({ error: expect.any(String) });
  });

  it("also asks again when the saved key comes from a secret provider", () => {
    expect(
      planCliProxyConnectionSave({
        current: {
          addresses: ["https://proxy.example.test"],
          apiKey: { provider: SecretProviderId.make("onepassword"), reference: "t3/proxy" },
        },
        addressesText: "https://proxy.example.test, https://other.test",
        keyDraft: "",
      }),
    ).toEqual({ error: expect.any(String) });
  });

  it("lets a first address save without a key, for the server to report", () => {
    expect(
      planCliProxyConnectionSave({
        current: undefined,
        addressesText: "http://a.test",
        keyDraft: "",
      }),
    ).toEqual({ connection: { addresses: ["http://a.test"], apiKey: "" } });
  });

  it("removes the connection when both fields are empty", () => {
    expect(planCliProxyConnectionSave({ current: saved, addressesText: "", keyDraft: "" })).toEqual(
      { connection: undefined },
    );
  });
});

describe("supportsCliProxy", () => {
  it.each([
    ["a Claude instance", { driver: claude }, true],
    ["a Codex instance with no saved setup mode", { driver: codex }, true],
    [
      "a Codex instance signed in by hand",
      { driver: codex, config: { setupMode: "existing" } },
      true,
    ],
    [
      "a ChatGPT-managed Codex instance",
      { driver: codex, config: { setupMode: "managed" } },
      false,
    ],
    ["another driver", { driver: gemini, config: { useCliProxy: true } }, false],
  ])("shows the switch for %s: %s", (_name, instance, expected) => {
    expect(supportsCliProxy(instance as ProviderInstanceConfig)).toBe(expected);
  });
});

describe("the per-instance switch", () => {
  const instance = {
    driver: claude,
    displayName: "Work",
    enabled: false,
    environment: [{ name: "TOKEN", value: "", sensitive: true, valueRedacted: true }],
    config: { homePath: "~/.claude-work", launchArgs: "--chrome" },
  };
  const config = instance.config;

  it("turns on and off while keeping every other saved field", () => {
    const on = withCliProxySwitch(instance, true);
    expect(on).toEqual({ ...instance, config: { ...config, useCliProxy: true } });
    expect(usesCliProxy(on)).toBe(true);
    const off = withCliProxySwitch(on, false);
    expect(usesCliProxy(off)).toBe(false);
    expect(off).toEqual({ ...instance, config: { ...config, useCliProxy: false } });
  });

  it("reads as off for an instance with no saved config", () => {
    expect(usesCliProxy({ driver: codex })).toBe(false);
    expect(withCliProxySwitch({ driver: codex }, true)).toEqual({
      driver: codex,
      config: { useCliProxy: true },
    });
  });
});
