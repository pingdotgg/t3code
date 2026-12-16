import { afterEach, expect, it, vi } from "@effect/vitest";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Effect from "effect/Effect";

import "./runtime";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("does not export relay spans even with a collector and an older desktop bridge", async () => {
  vi.resetModules();
  vi.stubEnv("VITE_RELAY_OTLP_TRACES_URL", "https://telemetry.example.test/v1/traces");
  vi.stubEnv("VITE_RELAY_OTLP_TRACES_DATASET", "relay-test");
  vi.stubEnv("VITE_RELAY_OTLP_TRACES_TOKEN", "test-token");
  vi.stubGlobal("window", { desktopBridge: { getRelayTelemetryEnabled: () => true } });
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchFn);

  const { runtime } = await import("./runtime");
  try {
    expect(
      await runtime.runPromise(
        Effect.succeed("connected").pipe(
          Effect.withSpan("relay.operation"),
          withRelayClientTracing,
        ),
      ),
    ).toBe("connected");
  } finally {
    await runtime.dispose();
  }
  expect(fetchFn).not.toHaveBeenCalled();
});
