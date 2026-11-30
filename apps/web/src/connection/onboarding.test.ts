import { EnvironmentId, type PeerLinkClientPairingResult } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import { connectToLinkedEnvironment } from "./onboarding";

const host = "https://destination.example";
const environmentId = EnvironmentId.make("destination");

function pairingOptions(id = environmentId) {
  const pairing: PeerLinkClientPairingResult = {
    type: "credential",
    credential: "one-time-code",
    environmentId: id,
    label: "Destination",
    urls: [host],
    expiresAt: DateTime.makeUnsafe(0),
  };
  return {
    label: pairing.label,
    requestPairing: vi.fn(async () => pairing),
    reaches: vi.fn(async () => true),
    pair: vi.fn(async () => true),
  };
}

describe("connectToLinkedEnvironment", () => {
  it.each([
    { reachable: true, outcome: "connected" },
    { reachable: false, outcome: "unreachable" },
  ])("shares an in-flight attempt that ends $outcome", async ({ reachable, outcome }) => {
    const probe = Promise.withResolvers<boolean>();
    const options = pairingOptions();
    options.reaches.mockImplementationOnce(() => probe.promise);

    const first = connectToLinkedEnvironment(environmentId, options);
    const second = connectToLinkedEnvironment(environmentId, options);
    probe.resolve(reachable);

    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ type: outcome }),
      expect.objectContaining({ type: outcome }),
    ]);
    expect(options.requestPairing).toHaveBeenCalledTimes(1);
    expect(options.pair).toHaveBeenCalledTimes(reachable ? 1 : 0);

    if (!reachable) {
      await expect(connectToLinkedEnvironment(environmentId, options)).resolves.toEqual({
        type: "connected",
      });
      expect(options.requestPairing).toHaveBeenCalledTimes(2);
      expect(options.pair).toHaveBeenCalledTimes(1);
    }
  });

  it("connects a different destination while a probe is pending", async () => {
    const probe = Promise.withResolvers<boolean>();
    const options = pairingOptions();
    options.reaches.mockImplementationOnce(() => probe.promise);
    const first = connectToLinkedEnvironment(environmentId, options);

    const otherId = EnvironmentId.make("other-destination");
    try {
      await expect(connectToLinkedEnvironment(otherId, pairingOptions(otherId))).resolves.toEqual({
        type: "connected",
      });
    } finally {
      probe.resolve(false);
      await first;
    }
  });
});
