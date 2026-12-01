import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  hasCloudPublicConfig,
  relayTelemetryEnabled,
  resolveRelayTracingConfig,
  setServerRelayTelemetry,
} from "./publicConfig.ts";

afterEach(() => {
  setServerRelayTelemetry(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudPublicConfig", () => {
  it("rejects an insecure relay URL", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "http://relay.example.test");

    expect(hasCloudPublicConfig()).toBe(false);
  });

  describe("browser origins", () => {
    beforeEach(() => {
      vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("clerk.example.com$")}`);
      vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
      vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    });

    it.each(["https://example.com", "https://nightly.app.example.com:443"])(
      "enables production auth on the configured root and subdomains: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(true);
      },
    );

    it.each(["http://localhost:3773", "https://machine.example.ts.net"])(
      "disables production auth on private browser origins: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(false);
      },
    );

    it.each(["http://app.example.com:443", "https://app.example.com:3773"])(
      "rejects unsupported schemes and ports even on the configured domain: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(false);
      },
    );

    it.each(["https://notexample.com", "https://example.com.evil.test"])(
      "rejects domain lookalikes: %s",
      (origin) => {
        vi.stubGlobal("window", { location: new URL(origin) });

        expect(hasCloudPublicConfig()).toBe(false);
      },
    );

    it.each([
      ["https://tenant.clerk.accounts.dev", true],
      ["https://other.clerk.accounts.dev", false],
    ])("keeps a provider hostname scoped to its own instance: %s", (origin, expected) => {
      vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("tenant.clerk.accounts.dev$")}`);
      vi.stubGlobal("window", { location: new URL(origin) });

      expect(hasCloudPublicConfig()).toBe(expected);
    });

    it("keeps production keys available in the Electron auth shell", () => {
      vi.stubGlobal("window", { location: new URL("file:///app/index.html"), desktopBridge: {} });

      expect(hasCloudPublicConfig()).toBe(true);
    });
  });
});

describe("relay tracing consent", () => {
  const RELAY_TRACING = {
    tracesUrl: "https://telemetry.example.test/v1/traces",
    tracesDataset: "relay-test",
    tracesToken: "test-token",
  };

  beforeEach(() => {
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", RELAY_TRACING.tracesUrl);
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_DATASET", RELAY_TRACING.tracesDataset);
    vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", RELAY_TRACING.tracesToken);
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://app.example.test");
  });

  describe("hosted app", () => {
    beforeEach(() => {
      vi.stubGlobal("window", { location: new URL("https://app.example.test/") });
    });

    it("sends nothing while no server preference exists", () => {
      expect(resolveRelayTracingConfig()).toBeNull();
      expect(relayTelemetryEnabled()).not.toBe(true);
    });

    it("sends nothing when the server preference is off", () => {
      setServerRelayTelemetry(false);

      expect(resolveRelayTracingConfig()).toBeNull();
      expect(relayTelemetryEnabled()).not.toBe(true);
    });

    it("sends when the server preference is on", () => {
      setServerRelayTelemetry(true);

      expect(resolveRelayTracingConfig()).toEqual(RELAY_TRACING);
      expect(relayTelemetryEnabled()).toBe(true);
    });
  });

  describe("browser served by its own server", () => {
    beforeEach(() => {
      vi.stubGlobal("window", { location: new URL("http://localhost:3773/") });
    });

    it("keeps the exporter ready but not sending until the server answers", () => {
      expect(resolveRelayTracingConfig()).toEqual(RELAY_TRACING);
      expect(relayTelemetryEnabled()).not.toBe(true);
    });

    it("sends nothing when the server preference is off", () => {
      setServerRelayTelemetry(false);

      expect(resolveRelayTracingConfig()).toBeNull();
    });
  });
});
