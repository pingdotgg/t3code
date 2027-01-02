import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { IrohForward } from "@t3tools/iroh";

import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as DesktopIrohForwards from "./DesktopIrohForwards.ts";

const address = (n: number, relay?: string) =>
  `iroh://${n.toString(16).padEnd(64, "0")}/${
    relay === undefined ? "" : `?relay=${encodeURIComponent(relay)}`
  }`;

// Not 127.0.0.1: the main process sends that host's cookies, this computer's sign-in included.
const loopback = (port: number, n = 1) =>
  `http://${n.toString(16).padEnd(16, "0")}.localhost:${port}/`;

interface FakeForward extends IrohForward {
  /** Settles once `close` ran. */
  readonly closed: Promise<void>;
  changes: number;
  failNetworkChange: boolean;
  open: boolean;
  relayUrl: string | undefined;
}

function fakeForward(port: number): FakeForward {
  const closed = Promise.withResolvers<void>();
  const self: FakeForward = {
    port,
    path: () => null,
    isOpen: () => self.open,
    setRelayUrl: (relayUrl) => {
      self.relayUrl = relayUrl;
    },
    networkChange: async () => {
      self.changes += 1;
      if (self.failNetworkChange) throw new Error("endpoint closed");
    },
    close: async () => {
      closed.resolve();
    },
    closed: closed.promise,
    changes: 0,
    failNetworkChange: false,
    open: true,
    relayUrl: undefined,
  };
  return self;
}

interface Harness {
  readonly layer: Layer.Layer<DesktopIrohForwards.DesktopIrohForwards>;
  readonly opened: FakeForward[];
  /** Resolves once `openForward` was called, with its result still held back. */
  readonly entered: Promise<void>;
  failOpen: boolean;
  release(): void;
  /** Resolves once at least `count` forwards finished opening. */
  awaitOpened(count: number): Promise<void>;
  /** Fires the resume listener the service subscribed to. */
  wake(): void;
}

/** `gated` holds every opening until `release`, so callers can be seen arriving while one is in flight. */
function harness(
  options: { readonly gated?: boolean; readonly loadNative?: () => Promise<unknown> } = {},
): Harness {
  const opened: FakeForward[] = [];
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const waiters: Array<{ count: number; resolve: () => void }> = [];
  let failOpen = false;
  let onResume: (() => void) | undefined;
  if (options.gated !== true) gate.resolve();

  const layer = DesktopIrohForwards.layer({
    loadNative: options.loadNative ?? (async () => undefined),
    openForward: async () => {
      entered.resolve();
      await gate.promise;
      if (failOpen) throw new Error("listen EADDRINUSE");
      const forward = fakeForward(41000 + opened.length);
      opened.push(forward);
      for (const waiter of waiters.splice(0)) {
        if (opened.length >= waiter.count) waiter.resolve();
      }
      return forward;
    },
  }).pipe(
    Layer.provide(
      Layer.succeed(
        ElectronPowerMonitor.ElectronPowerMonitor,
        ElectronPowerMonitor.ElectronPowerMonitor.of({
          isOnBatteryPower: Effect.succeed(false),
          getSystemIdleTime: Effect.succeed(0),
          getSystemIdleState: () => Effect.succeed("active"),
          getCurrentThermalState: Effect.succeed("nominal"),
          onSimpleEvent: (name, listener) =>
            Effect.sync(() => {
              if (name === "resume") onResume = () => listener();
            }),
          onThermalStateChange: () => Effect.void,
          onSpeedLimitChange: () => Effect.void,
        }),
      ),
    ),
  );

  return {
    layer,
    opened,
    entered: entered.promise,
    get failOpen() {
      return failOpen;
    },
    set failOpen(value: boolean) {
      failOpen = value;
    },
    release: () => gate.resolve(),
    awaitOpened: (count) =>
      opened.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.push({ count, resolve })),
    wake: () => onResume?.(),
  };
}

const forwardsOf = (h: Harness) =>
  Layer.build(h.layer).pipe(Effect.map(Context.get(DesktopIrohForwards.DesktopIrohForwards)));

const reasonOf = (exit: Exit.Exit<unknown, DesktopIrohForwards.DesktopIrohResolveError>) => {
  const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
  return Option.isSome(failure) ? failure.value.reason : undefined;
};

describe("desktop iroh forwards", () => {
  it.effect("shares one forward per address across repeated and concurrent callers", () =>
    Effect.gen(function* () {
      const h = harness({ gated: true });
      const forwards = yield* forwardsOf(h);

      const pending = yield* Effect.forkChild(
        Effect.all(
          [
            forwards.resolve(address(1)),
            forwards.resolve(address(1, "https://r.example/")),
            forwards.resolve(address(1)),
          ],
          { concurrency: "unbounded" },
        ),
        { startImmediately: true },
      );
      yield* Effect.promise(() => h.entered);
      h.release();
      const [first, second, third] = yield* Fiber.join(pending);
      assert.equal(h.opened.length, 1);
      const expected = {
        httpBaseUrl: loopback(h.opened[0]!.port),
        wsBaseUrl: loopback(h.opened[0]!.port).replace("http:", "ws:"),
      };
      assert.deepEqual([first, second, third], [expected, expected, expected]);

      const other = yield* forwards.resolve(address(2));
      assert.equal(h.opened.length, 2);
      assert.notEqual(other.httpBaseUrl, expected.httpBaseUrl);
      // An address that differs only by relay hint stays on the first forward, which dials there next.
      const hinted = yield* forwards.resolve(address(1, "https://new.example/"));
      assert.equal(hinted.httpBaseUrl, expected.httpBaseUrl);
      assert.equal(h.opened[0]!.relayUrl, "https://new.example/");
      assert.equal(h.opened.length, 2);
    }),
  );

  it.effect("keeps a forward that finishes opening after its waiter left", () =>
    Effect.gen(function* () {
      const h = harness({ gated: true });
      const forwards = yield* forwardsOf(h);

      const abandoned = yield* Effect.forkChild(forwards.resolve(address(1)), {
        startImmediately: true,
      });
      yield* Effect.promise(() => h.entered);
      yield* Fiber.interrupt(abandoned);
      h.release();
      yield* Effect.promise(() => h.awaitOpened(1));

      const reused = yield* forwards.resolve(address(1));
      assert.equal(reused.httpBaseUrl, loopback(h.opened[0]!.port));
      assert.equal(h.opened.length, 1);
    }),
  );

  it.effect("closes a forward that finishes opening after everything was closed", () =>
    Effect.gen(function* () {
      const h = harness({ gated: true });
      const forwards = yield* forwardsOf(h);
      const pending = yield* Effect.forkChild(Effect.exit(forwards.resolve(address(1))), {
        startImmediately: true,
      });
      yield* Effect.promise(() => h.entered);
      yield* forwards.closeAll;
      h.release();
      assert.equal(reasonOf(yield* Fiber.join(pending)), "unreachable");
      yield* Effect.promise(() => h.opened[0]!.closed);
    }),
  );

  it.effect("opens nothing once the app is closing", () =>
    Effect.gen(function* () {
      const h = harness();
      const forwards = yield* Effect.scoped(forwardsOf(h));
      assert.equal(reasonOf(yield* Effect.exit(forwards.resolve(address(1)))), "unreachable");
      assert.equal(h.opened.length, 0);
    }),
  );

  it.effect("replaces a forward that died and tells the live ones when the device wakes", () =>
    Effect.gen(function* () {
      const h = harness();
      const forwards = yield* forwardsOf(h);
      const first = yield* forwards.resolve(address(1));
      yield* forwards.resolve(address(2));
      const [a, b] = [h.opened[0]!, h.opened[1]!];
      b.failNetworkChange = true;

      h.wake();
      assert.equal(a.changes, 1);
      yield* Effect.promise(() => b.closed);
      // The one that could not take the network change is rebuilt on its next use; the other stays.
      assert.equal((yield* forwards.resolve(address(1))).httpBaseUrl, first.httpBaseUrl);
      const rebuilt = yield* forwards.resolve(address(2));
      assert.equal(h.opened.length, 3);
      assert.equal(rebuilt.httpBaseUrl, loopback(h.opened[2]!.port, 2));

      yield* forwards.closeAll;
      yield* Effect.forEach(h.opened, (forward) => Effect.promise(() => forward.closed));
      const fresh = yield* forwards.resolve(address(1));
      assert.equal(h.opened.length, 4);
      assert.equal(fresh.httpBaseUrl, loopback(h.opened[3]!.port));

      h.opened[3]!.open = false;
      const replaced = yield* forwards.resolve(address(1));
      assert.equal(replaced.httpBaseUrl, loopback(h.opened[4]!.port));
    }),
  );

  it.effect("tells a malformed address, a missing addon and a failed open apart", () =>
    Effect.gen(function* () {
      const h = harness({
        loadNative: async () => {
          throw new Error("Cannot find native binding");
        },
      });
      const forwards = yield* forwardsOf(h);

      const malformed = yield* Effect.exit(forwards.resolve(`iroh://${"zz".repeat(32)}/`));
      assert.equal(reasonOf(malformed), "invalid");
      assert.equal(reasonOf(yield* Effect.exit(forwards.resolve(address(1)))), "unsupported");
      assert.equal(h.opened.length, 0);
    }),
  );

  it.effect("tries again after an open failed", () =>
    Effect.gen(function* () {
      const h = harness();
      h.failOpen = true;
      const forwards = yield* forwardsOf(h);

      const failed = yield* Effect.exit(forwards.resolve(address(1)));
      assert.equal(reasonOf(failed), "unreachable");
      h.failOpen = false;
      assert.equal((yield* forwards.resolve(address(1))).httpBaseUrl, loopback(h.opened[0]!.port));
    }),
  );
});
