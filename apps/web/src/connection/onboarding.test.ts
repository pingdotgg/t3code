import { EnvironmentId, type PeerLinkClientPairingResult } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import { connectToLinkedEnvironment } from "./onboarding";

const host = "https://destination.example";
const environmentId = EnvironmentId.make("destination");

function pairingOptions(peer = "peer-a") {
  const pairing: PeerLinkClientPairingResult = {
    type: "credential",
    credential: "one-time-code",
    environmentId,
    label: "Destination",
    urls: [host],
    expiresAt: DateTime.makeUnsafe(0),
  };
  return {
    viaEnvironmentId: EnvironmentId.make(peer),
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

  it.each([
    { reachable: true, outcome: "connected" },
    { reachable: false, outcome: "unreachable" },
  ])(
    "shares a $outcome attempt with another peer when possible",
    async ({ reachable, outcome }) => {
      const probe = Promise.withResolvers<boolean>();
      const peerA = pairingOptions();
      const peerB = pairingOptions("peer-b");
      peerA.reaches.mockImplementationOnce(() => probe.promise);

      const first = connectToLinkedEnvironment(environmentId, peerA);
      const second = connectToLinkedEnvironment(environmentId, peerB);
      const third = connectToLinkedEnvironment(environmentId, peerB);
      expect(peerB.requestPairing).not.toHaveBeenCalled();
      probe.resolve(reachable);

      await expect(Promise.all([first, second, third])).resolves.toEqual([
        expect.objectContaining({ type: outcome }),
        { type: "connected" },
        { type: "connected" },
      ]);
      expect(peerB.requestPairing).toHaveBeenCalledTimes(reachable ? 0 : 1);
      expect(peerB.pair).toHaveBeenCalledTimes(reachable ? 0 : 1);
    },
  );
});
