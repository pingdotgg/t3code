import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

<<<<<<< HEAD
import {
  hasCloudPublicConfig,
  relayTelemetryEnabled,
  resolveRelayTracingConfig,
  setServerRelayTelemetry,
} from "./publicConfig.ts";
||||||| 163c174803
import { hasCloudPublicConfig } from "./publicConfig.ts";
=======
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig.ts";
>>>>>>> 48308f146c

afterEach(() => {
  setServerRelayTelemetry(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hasCloudPublicConfig", () => {
  it("uses desktop defaults only when the frontend has no Connect deployment", () => {
    const connectConfig = {
      clerkPublishableKey: `pk_live_${btoa("clerk.example.com$")}`,
      clerkJwtTemplate: "desktop",
      relayUrl: "https://relay.example.com",
    };
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "");
    vi.stubGlobal("window", { desktopBridge: {} });
    expect(hasCloudPublicConfig()).toBe(false);

    vi.stubGlobal("window", { desktopBridge: { connectConfig } });
    expect(resolveCloudPublicConfig()).toMatchObject(connectConfig);
    expect(hasCloudPublicConfig()).toBe(true);

    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://self-hosted.example.test");
    expect(hasCloudPublicConfig()).toBe(false);
    expect(resolveCloudPublicConfig().clerkPublishableKey).toBeNull();

    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_self_hosted");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "self-hosted");
    expect(resolveCloudPublicConfig()).toMatchObject({
      clerkPublishableKey: "pk_test_self_hosted",
      clerkJwtTemplate: "self-hosted",
      relayUrl: "https://self-hosted.example.test",
    });
  });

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
