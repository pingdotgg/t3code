import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopBridge, DesktopProviderAuthCallbackDelivery } from "@t3tools/contracts/ipc";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { startProviderAuthDelivery } from "./providerAuthDelivery";

const originalWindow = globalThis.window;

describe("startProviderAuthDelivery", () => {
  afterEach(() => {
    Object.defineProperty(globalThis, "window", {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  });

  it("subscribes to desktop shell callbacks and forwards delivered payloads", () => {
    let pushedListener: ((delivery: DesktopProviderAuthCallbackDelivery) => void) | undefined;
    const deliveredPayload: DesktopProviderAuthCallbackDelivery = {
      environmentId: EnvironmentId.make("local"),
      instanceId: ProviderInstanceId.make("codex"),
      flowId: "flow-pushed",
      callbackUrl: "http://127.0.0.1:51234/auth/callback?state=s&code=c2",
    };

    const desktopBridge = {
      onProviderAuthCallback: vi.fn((listener) => {
        pushedListener = listener;
        return () => undefined;
      }),
    } as unknown as DesktopBridge;

    Object.defineProperty(globalThis, "window", {
      value: {
        location: new URL("t3code://app/#/settings/providers?environmentId=local&instanceId=codex"),
        history: { state: null, replaceState: vi.fn() },
        desktopBridge,
      },
      configurable: true,
      writable: true,
    });

    const delivered: DesktopProviderAuthCallbackDelivery[] = [];
    startProviderAuthDelivery((delivery) => {
      delivered.push(delivery);
    });

    pushedListener?.(deliveredPayload);
    expect(delivered).toEqual([deliveredPayload]);
  });
});
