/**
 * The desktop's end of the E2EE tunnel. The renderer can't hold a raw socket, so the main
 * process runs one loopback forwarder per host and pin for the app's lifetime, and the
 * renderer talks to the host through it.
 */
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import type { DesktopE2eeTunnelOpenResult } from "@t3tools/contracts/ipc";
import { makeForwarder, verifyTunnel } from "@t3tools/shared/e2eeTunnelNode";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";

export class DesktopE2eeTunnel extends Context.Service<
  DesktopE2eeTunnel,
  {
    /**
     * Proves the pin with one handshake, then returns the loopback base URL that carries
     * `httpBaseUrl` through the tunnel.
     */
    readonly open: (input: {
      readonly httpBaseUrl: string;
      readonly pin: string;
    }) => Effect.Effect<
      DesktopE2eeTunnelOpenResult,
      Effect.Error<ReturnType<typeof makeForwarder>>
    >;
  }
>()("@t3tools/desktop/e2ee/DesktopE2eeTunnel") {}

export const layer = Layer.effect(
  DesktopE2eeTunnel,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const locks = yield* KeyedLock.make<string>();
    const opened = new Map<string, string>();
    return DesktopE2eeTunnel.of({
      open: Effect.fn("DesktopE2eeTunnel.open")(function* (input) {
        const verified = yield* verifyTunnel(input).pipe(Effect.result);
        if (Result.isFailure(verified)) {
          return verified.failure._tag === "E2eeTunnelError" &&
            verified.failure.reason === "pin-mismatch"
            ? ({ _tag: "KeyMismatch" } as const)
            : ({ _tag: "Unreachable", detail: verified.failure.message } as const);
        }
        const key = `${new URL(input.httpBaseUrl).origin}\u0000${input.pin}`;
        const httpBaseUrl = yield* locks.withLock(
          key,
          Effect.gen(function* () {
            const existing = opened.get(key);
            if (existing !== undefined) return existing;
            const forwarder = yield* makeForwarder(input).pipe(Scope.provide(scope));
            opened.set(key, forwarder.httpBaseUrl);
            return forwarder.httpBaseUrl;
          }),
        );
        return { _tag: "Forwarding", httpBaseUrl } as const;
      }),
    });
  }),
);
