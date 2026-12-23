import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  hasHostedPairingRequest,
  isHostedStaticApp,
  isRelayHostedWebUi,
  readHostedPairingRequest,
} from "./hostedPairing";

describe("hostedPairing", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("reads hosted pairing host and query token parameters", () => {
    const url = new URL("https://app.t3.codes/pair?host=100.64.1.2:3773&token=ABCD1234");

    expect(readHostedPairingRequest(url)).toEqual({
      host: "100.64.1.2:3773",
      token: "ABCD1234",
      label: "",
    });
    expect(hasHostedPairingRequest(url)).toBe(true);
  });

  it("treats relay-served static web UI meta tag as hosted static app", () => {
    vi.stubGlobal("document", {
      querySelector: (selector: string) =>
        selector === 'meta[name="agent-vela-relay-hosted"]'
          ? { getAttribute: (name: string) => (name === "content" ? "1" : null) }
          : null,
    });

    expect(isRelayHostedWebUi()).toBe(true);
    expect(isHostedStaticApp(new URL("https://relay.example.com/"))).toBe(true);
  });
});
