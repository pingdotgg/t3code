import { DesktopIrohResolveFailureReason, type DesktopIrohResolved } from "@t3tools/contracts/ipc";
import {
  forwardIroh,
  InvalidIrohAddressError,
  type IrohAddress,
  type IrohForward,
} from "@t3tools/iroh";
import { irohLocalHost, irohOrigin, parseIrohUrl } from "@t3tools/shared/irohUrl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";

export class DesktopIrohResolveError extends Schema.TaggedError<DesktopIrohResolveError>()(
  "DesktopIrohResolveError",
  {
    reason: DesktopIrohResolveFailureReason,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unsupported":
        return "This build of T3 Code cannot run iroh on this device.";
      case "invalid":
        return "Not an iroh address.";
      case "unreachable":
        return "The local connection could not be opened.";
    }
  }
}

export class DesktopIrohForwards extends Context.Service<
  DesktopIrohForwards,
  {
    /** Loopback URLs that reach the machine. Every caller of one address shares its forward. */
    readonly resolve: (
      irohUrl: string,
    ) => Effect.Effect<DesktopIrohResolved, DesktopIrohResolveError>;
    readonly closeAll: Effect.Effect<void>;
  }
>()("@t3tools/desktop/iroh/DesktopIrohForwards") {}

export interface DesktopIrohForwardsLayerOptions {
  /** Loads the native addon; a platform without a binary rejects here, and nothing else is tried. */
  readonly loadNative?: () => Promise<unknown>;
  readonly openForward?: (remote: IrohAddress) => Promise<IrohForward>;
}

const localUrls = (address: IrohAddress, port: number): DesktopIrohResolved => {
  const host = irohLocalHost(address.endpointId, port);
  return { httpBaseUrl: `http://${host}/`, wsBaseUrl: `ws://${host}/` };
};

/** @public */
export const make = Effect.fn("desktop.iroh.make")(function* (
  options: DesktopIrohForwardsLayerOptions,
): Effect.fn.Return<
  DesktopIrohForwards["Service"],
  never,
  ElectronPowerMonitor.ElectronPowerMonitor | Scope.Scope
> {
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const loadNative = options.loadNative ?? ((): Promise<unknown> => import("@number0/iroh"));
  const openForward = options.openForward ?? ((remote) => forwardIroh({ remote }));
  const forwards = new Map<string, IrohForward>();
  // A waiter can be interrupted while iroh binds; the forward still lands here for the next caller.
  const openings = new Map<string, Promise<IrohForward>>();

  const retire = (origin: string, forward: IrohForward) => {
    if (forwards.get(origin) !== forward) return Effect.void;
    forwards.delete(origin);
    return Effect.promise(() => forward.close().catch(() => undefined));
  };

  /** The open forward for an address. One whose port or endpoint is gone is dropped. */
  const usable = (origin: string): IrohForward | undefined => {
    const forward = forwards.get(origin);
    if (forward === undefined || forward.isOpen()) return forward;
    runFork(retire(origin, forward));
    return undefined;
  };

  const closeAll = Effect.gen(function* () {
    // A forward still opening sees it was dropped here, and closes itself.
    yield* Effect.sync(() => openings.clear());
    const entries = yield* Effect.sync(() => [...forwards]);
    yield* Effect.forEach(entries, ([origin, forward]) => retire(origin, forward), {
      concurrency: "unbounded",
    });
  });
  let closed = false;
  yield* Effect.addFinalizer(() => {
    closed = true;
    return closeAll;
  });

  // A forward that cannot take a network change is not usable afterwards, so the next resolve rebuilds it.
  yield* powerMonitor.onSimpleEvent("resume", () => {
    for (const [origin, forward] of forwards) {
      void forward.networkChange().catch(() => runFork(retire(origin, forward)));
    }
  });

  // Checks the live and pending maps in one synchronous step, so a caller that was loading the addon
  // while another finished opening joins that forward instead of opening a second one.
  const open = (origin: string, address: IrohAddress): Promise<IrohForward> => {
    if (closed) return Promise.reject(new Error("The app is closing."));
    const live = usable(origin);
    if (live !== undefined) return Promise.resolve(live);
    const pending = openings.get(origin);
    if (pending !== undefined) return pending;
    const opened: Promise<IrohForward> = openForward(address).then(
      async (forward) => {
        if (openings.get(origin) !== opened) {
          await forward.close();
          throw new Error("The connection was closed while it was opening.");
        }
        openings.delete(origin);
        forwards.set(origin, forward);
        return forward;
      },
      (cause: unknown) => {
        if (openings.get(origin) === opened) openings.delete(origin);
        throw cause;
      },
    );
    openings.set(origin, opened);
    return opened;
  };

  return DesktopIrohForwards.of({
    resolve: Effect.fn("desktop.iroh.resolve")(function* (irohUrl) {
      const address = parseIrohUrl(irohUrl);
      if (address === null) return yield* new DesktopIrohResolveError({ reason: "invalid" });
      const origin = irohOrigin(address);
      const live = usable(origin);
      if (live !== undefined) {
        if (address.relayUrl !== undefined) live.setRelayUrl(address.relayUrl);
        return localUrls(address, live.port);
      }
      yield* Effect.tryPromise({
        try: () => loadNative(),
        catch: (cause) => new DesktopIrohResolveError({ reason: "unsupported", cause }),
      });
      const forward = yield* Effect.tryPromise({
        try: () => open(origin, address),
        catch: (cause) =>
          new DesktopIrohResolveError({
            reason: cause instanceof InvalidIrohAddressError ? "invalid" : "unreachable",
            cause,
          }),
      });
      // This call may have joined an opening that began with an older relay.
      if (address.relayUrl !== undefined) forward.setRelayUrl(address.relayUrl);
      return localUrls(address, forward.port);
    }),
    closeAll,
  });
});

export const layer = (options: DesktopIrohForwardsLayerOptions = {}) =>
  Layer.effect(DesktopIrohForwards, make(options));
