import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeMobileIrohGateway } from "./mobileIrohGateway.ts";

const id = "ab".repeat(32);
const url = `iroh://${id}/`;

describe("mobile iroh", () => {
  it.effect("checks the listener and updates the relay after a move", () =>
    Effect.gen(function* () {
      const start = vi.fn().mockResolvedValueOnce(1234).mockResolvedValueOnce(4321);
      const networkChange = vi.fn().mockResolvedValue(undefined);
      const gateway = makeMobileIrohGateway({ start, networkChange, stop: vi.fn() }, "127.0.0.2")!;
      expect(yield* gateway.resolve(url)).toEqual({
        httpBaseUrl: "http://127.0.0.2:1234/",
        wsBaseUrl: "ws://127.0.0.2:1234/",
      });
      gateway.networkChange();
      expect(networkChange).toHaveBeenCalledOnce();
      const next = yield* gateway.resolve(`${url}?relay=https://relay.example`);
      expect(start).toHaveBeenLastCalledWith(id, "https://relay.example/", []);
      expect(next.httpBaseUrl).toBe("http://127.0.0.2:4321/");
    }),
  );

  it.effect("retries a failed start, but not an invalid key or an unsupported device", () =>
    Effect.gen(function* () {
      expect(makeMobileIrohGateway(null, "127.0.0.2")).toBeNull();
      const start = vi
        .fn()
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(-1)
        .mockRejectedValueOnce(new Error("bind failed"));
      const native = { start, networkChange: vi.fn(), stop: vi.fn() };
      const gateway = makeMobileIrohGateway(native, "127.0.0.2")!;
      const failure = Effect.flip(gateway.resolve(url));
      expect(yield* failure).toMatchObject({
        reason: "configuration",
        detail: "That iroh address is not valid.",
      });
      expect(yield* failure).toMatchObject({ reason: "unsupported", hop: "device" });
      expect(yield* failure).toMatchObject({
        _tag: "ConnectionTransientError",
        reason: "remote-unavailable",
        detail: "Could not open an iroh connection.",
      });
    }),
  );
});
