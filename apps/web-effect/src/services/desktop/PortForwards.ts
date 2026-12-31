import type { DesktopPortForward } from "@t3tools/contracts/ipc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { DesktopBridgeRef } from "../../lib/desktop.ts";
import * as T3Rpc from "../T3Rpc.ts";

export class PortForwardError extends Schema.TaggedError<PortForwardError>()("PortForwardError", {
  port: Schema.Number,
  /** What the desktop reported, for the reasons the person can act on. */
  reason: Schema.Literals(["same-machine", "unreachable", "failed"]),
  /** The desktop's own text, shown to the person only when `reason` is "failed", as apps/web does. */
  detail: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Port forward for ${this.port} failed (${this.reason})`;
  }
}

/** `url` with its host and port moved to the forward's end on this machine. */
export const forwardedUrl = (forward: DesktopPortForward, url?: string): string => {
  const local = new URL(url ?? "http://localhost/");
  local.hostname = "localhost";
  local.port = String(forward.localPort);
  return local.toString();
};

const failure = (port: number, cause: unknown) => {
  // Electron flattens main-process errors into "Error invoking remote method '…': Tag: text".
  const raw = cause instanceof Error ? cause.message : String(cause);
  return new PortForwardError({
    port,
    reason: raw.includes("LoopbackTunnelSameMachineError")
      ? "same-machine"
      : raw.includes("LoopbackTunnelUnavailableError")
        ? "unreachable"
        : "failed",
    detail: raw.replace(/^Error invoking remote method '[^']*':\s*(\w+Error:\s*)?/u, ""),
    cause,
  });
};

/** apps/web's state/portForwards: another environment's loopback ports, forwarded to this machine. */
export class PortForwards extends Context.Service<
  PortForwards,
  {
    /** Every forward the desktop holds; empty outside the desktop app. */
    readonly forwards: Stream.Stream<ReadonlyArray<DesktopPortForward>>;
    /**
     * Whether the environment runs on another machine this desktop can forward from. The primary
     * and any route back to this computer (its own address, a relay) would only loop.
     */
    readonly forwardable: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
    readonly forward: (
      environmentId: EnvironmentId,
      port: number,
    ) => Effect.Effect<DesktopPortForward, PortForwardError>;
    readonly stop: (
      environmentId: EnvironmentId,
      port: number,
    ) => Effect.Effect<void, PortForwardError>;
  }
>()("@t3tools/web-effect/services/desktop/PortForwards") {}

const unavailable = PortForwards.of({
  forwards: Stream.succeed([]),
  forwardable: Effect.fn("PortForwards.forwardable")(function* () {
    return yield* Effect.succeed(false);
  }),
  forward: Effect.fn("PortForwards.forward")(function* (_environmentId, port) {
    return yield* failure(port, new Error("Port forwarding needs the desktop app."));
  }),
  stop: Effect.fn("PortForwards.stop")(function* () {}),
});

const make = Effect.gen(function* () {
  const bridge = (yield* DesktopBridgeRef)?.preview;
  if (!bridge) return unavailable;
  const rpc = yield* T3Rpc.T3Rpc;

  const forwards = Stream.callback<ReadonlyArray<DesktopPortForward>>((queue) =>
    Effect.gen(function* () {
      let changed = false;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          bridge.onPortForwards((next) => {
            changed = true;
            Queue.offerUnsafe(queue, next);
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
      const initial = yield* Effect.promise(() => bridge.listPortForwards());
      if (!changed) Queue.offerUnsafe(queue, initial);
    }),
  );

  return PortForwards.of({
    forwards,
    forwardable: Effect.fn("PortForwards.forwardable")(function* (environmentId) {
      if ((yield* rpc.environmentId) === environmentId) return false;
      // The probe can fail while the environment briefly reconnects.
      const shares = yield* Effect.tryPromise({
        try: () => bridge.sharesLoopback(environmentId),
        catch: (cause) => failure(0, cause),
      }).pipe(
        Effect.retry({ schedule: Schedule.exponential("1 second"), times: 4 }),
        Effect.orElseSucceed(() => true),
      );
      return !shares;
    }),
    forward: Effect.fn("PortForwards.forward")(function* (environmentId, port) {
      return yield* Effect.tryPromise({
        try: () => bridge.forwardPort(environmentId, port),
        catch: (cause) => failure(port, cause),
      });
    }),
    stop: Effect.fn("PortForwards.stop")(function* (environmentId, port) {
      yield* Effect.tryPromise({
        try: () => bridge.stopPortForward(environmentId, port),
        catch: (cause) => failure(port, cause),
      });
    }),
  });
});

export const layer = Layer.effect(PortForwards, make);

/** Browsers and tests: nothing forwards. */
export const layerUnavailable = Layer.succeed(PortForwards, unavailable);
