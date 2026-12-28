/**
 * This server as a tunnel client, for calls it makes to other environments: one loopback
 * forwarder per host origin and pin for the process lifetime, as the desktop app runs them.
 */
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { makeForwarder, verifyTunnel } from "@t3tools/shared/e2eeTunnelNode";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

export class E2eeTunnelDialer extends Context.Service<
  E2eeTunnelDialer,
  {
    /**
     * Returns the loopback origin that reaches `httpBaseUrl` through the tunnel, proving the
     * pin with one handshake when the forwarder is first opened. Later calls reuse it without
     * another round trip; every tunnel connection still refuses a key that doesn't match.
     * The host sees requests addressed to that origin.
     */
    readonly dial: (input: {
      readonly httpBaseUrl: string;
      readonly pin: string;
    }) => Effect.Effect<
      string,
      Effect.Error<ReturnType<typeof verifyTunnel | typeof makeForwarder>>
    >;
  }
>()("t3/e2ee/E2eeTunnelDialer") {}

export const layer = Layer.effect(
  E2eeTunnelDialer,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const locks = yield* KeyedLock.make<string>();
    const opened = new Map<string, string>();
    return E2eeTunnelDialer.of({
      dial: Effect.fn("E2eeTunnelDialer.dial")(function* (input) {
        const key = `${new URL(input.httpBaseUrl).origin}\u0000${input.pin}`;
        return yield* locks.withLock(
          key,
          Effect.gen(function* () {
            const existing = opened.get(key);
            if (existing !== undefined) return existing;
            yield* verifyTunnel(input);
            const forwarder = yield* makeForwarder(input).pipe(Scope.provide(scope));
            const origin = new URL(forwarder.httpBaseUrl).origin;
            opened.set(key, origin);
            return origin;
          }),
        );
      }),
    });
  }),
);
