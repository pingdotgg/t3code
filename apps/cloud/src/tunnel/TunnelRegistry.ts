import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { Tunnel } from "./Tunnel.ts";

export type CloseReason = "revoked" | "superseded" | "suspended";

/**
 * The live tunnels, by endpoint key.
 * shortcut: held in memory, so one cloud process serves every tunnel; route by endpoint key before
 * running a second one.
 */
export class TunnelRegistry extends Context.Service<
  TunnelRegistry,
  {
    readonly get: (endpointKey: string) => Tunnel | undefined;
    /** Replaces the connector before it. False when a newer generation is already connected. */
    readonly attach: (endpointKey: string, tunnel: Tunnel) => boolean;
    readonly detach: (endpointKey: string, tunnel: Tunnel) => void;
    readonly close: (endpointKey: string, reason: CloseReason) => Effect.Effect<void>;
  }
>()("@cabricode/cloud/tunnel/TunnelRegistry") {}

export const layer = Layer.effect(
  TunnelRegistry,
  Effect.gen(function* () {
    const tunnels = new Map<string, Tunnel>();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const tunnel of tunnels.values()) tunnel.close("restarting");
      }),
    );
    return TunnelRegistry.of({
      get: (endpointKey) => tunnels.get(endpointKey),
      attach: (endpointKey, tunnel) => {
        const current = tunnels.get(endpointKey);
        if (current && current.generation > tunnel.generation) return false;
        tunnels.set(endpointKey, tunnel);
        current?.close("superseded");
        return true;
      },
      detach: (endpointKey, tunnel) => {
        if (tunnels.get(endpointKey) === tunnel) tunnels.delete(endpointKey);
      },
      close: Effect.fn("TunnelRegistry.close")((endpointKey, reason) =>
        Effect.sync(() => {
          const tunnel = tunnels.get(endpointKey);
          tunnels.delete(endpointKey);
          tunnel?.close(reason);
        }),
      ),
    });
  }),
);
