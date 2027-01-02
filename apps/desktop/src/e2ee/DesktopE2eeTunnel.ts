/**
 * The desktop's end of the E2EE tunnel. The renderer can't hold a raw socket, so the main
 * process runs one loopback forwarder per host and pin for the app's lifetime, and the
 * renderer talks to the host through it.
 */
import type { DesktopE2eeTunnelOpenResult } from "@t3tools/contracts/ipc";
import { type makeForwarder, makeForwarders, verifyTunnel } from "@t3tools/shared/e2eeTunnelNode";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";

import * as DesktopDeviceKey from "./DesktopDeviceKey.ts";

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
    // After the app is ready, which encrypted storage needs; the first tunnel opens later still.
    const forwarders = yield* Effect.cached(
      DesktopDeviceKey.load.pipe(
        Effect.flatMap((device) => makeForwarders(undefined, Option.getOrUndefined(device))),
        Effect.provideContext(
          yield* Effect.context<Effect.Services<typeof DesktopDeviceKey.load> | Scope.Scope>(),
        ),
      ),
    );
    return DesktopE2eeTunnel.of({
      open: Effect.fn("DesktopE2eeTunnel.open")(function* (input) {
        const verified = yield* verifyTunnel(input).pipe(Effect.result);
        if (Result.isFailure(verified)) {
          return verified.failure._tag === "E2eeTunnelError" &&
            verified.failure.reason === "pin-mismatch"
            ? ({ _tag: "KeyMismatch" } as const)
            : ({ _tag: "Unreachable", detail: verified.failure.message } as const);
        }
        const { httpBaseUrl } = yield* (yield* forwarders)(input);
        return { _tag: "Forwarding", httpBaseUrl } as const;
      }),
    });
  }),
);
