import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { Message, MessageFlag, MessageType, sessionBus, type MessageBus, Variant } from "dbus-next";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopLowPowerMode from "./DesktopLowPowerMode.ts";

const modern = "org.freedesktop.UPower.PowerProfiles";
const legacy = "net.hadess.PowerProfiles";

class FakeBus extends NodeEvents.EventEmitter {
  readonly calls: Message[] = [];
  closed = false;
  readonly profiles: Record<string, string | Promise<string>>;
  constructor(profiles: FakeBus["profiles"]) {
    super();
    this.profiles = profiles;
  }
  async call(message: Message) {
    this.calls.push(message);
    const profile = await this.profiles[message.destination ?? ""];
    if (!profile) throw new Error("service unavailable");
    return { body: [new Variant("s", profile)] };
  }
  disconnect() {
    this.closed = true;
  }
}

function linux(bus: FakeBus | MessageBus, fallback?: string) {
  return DesktopLowPowerMode.make(() => bus as unknown as MessageBus).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provide(
      FileSystem.layerNoop(
        fallback === undefined
          ? {}
          : {
              readFileString: (path) => {
                assert.equal(path, "/sys/firmware/acpi/platform_profile");
                return Effect.succeed(fallback);
              },
            },
      ),
    ),
  );
}

const loopbackBus = Effect.fnUntraced(function* (refuse = false) {
  const accepted = Promise.withResolvers<NodeNet.Socket>();
  let socket: NodeNet.Socket | undefined;
  const server = NodeNet.createServer({ allowHalfOpen: true }, (peer) => {
    socket = peer;
    peer.resume();
    accepted.resolve(peer);
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      socket?.destroy();
      if (server.listening) server.close();
    }),
  );
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      }),
  );
  const address = server.address() as NodeNet.AddressInfo;
  if (refuse)
    yield* Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const bus = sessionBus({
    busAddress: `tcp:host=127.0.0.1,port=${address.port}`,
  }) as MessageBus & {
    _connection: NodeEvents.EventEmitter & { stream: NodeNet.Socket };
  };
  return { bus, accepted: accepted.promise };
});

describe("DesktopLowPowerMode", () => {
  it.effect("reads ActiveProfile over the system bus and releases the connection", () =>
    Effect.gen(function* () {
      const bus = new FakeBus({ [modern]: "power-saver", [legacy]: "balanced" });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const read = yield* linux(bus);
          assert.equal(yield* read, "true");
          bus.profiles[modern] = "performance";
          assert.equal(yield* read, "false");
          assert.deepEqual(
            bus.calls.map((call) => call.destination),
            [modern, modern],
          );
          const [query] = bus.calls;
          assert.equal(query?.path, "/org/freedesktop/UPower/PowerProfiles");
          assert.equal(query?.interface, "org.freedesktop.DBus.Properties");
          assert.equal(query?.member, "Get");
          assert.equal(query?.flags, MessageFlag.NO_AUTO_START);
          assert.equal(bus.listenerCount("error"), 1);
          assert.deepEqual(query?.body, [modern, "ActiveProfile"]);
          assert.isFalse(bus.closed);
        }),
      );
      assert.isTrue(bus.closed);
    }),
  );

  it.effect("uses the legacy daemon before ACPI and distinguishes quiet from low-power", () =>
    Effect.gen(function* () {
      const bus = new FakeBus({ [legacy]: "balanced" });
      assert.equal(yield* yield* linux(bus, "low-power"), "false");
      assert.deepEqual(
        bus.calls.map((call) => call.path),
        ["/org/freedesktop/UPower/PowerProfiles", "/net/hadess/PowerProfiles"],
      );
      assert.deepEqual(bus.calls[1]?.body, [legacy, "ActiveProfile"]);
      assert.equal(bus.calls[1]?.flags, MessageFlag.NO_AUTO_START);
      for (const [value, expected] of [
        ["low-power\n", "true"],
        ["quiet", "false"],
        ["balanced-performance", "false"],
        [" ", "unknown"],
        [undefined, "unknown"],
      ] as const) {
        const read = yield* linux(new FakeBus({}), value);
        assert.equal(yield* read, expected);
      }
    }),
  );

  it.effect("destroys a timed-out transport even when the peer keeps its end open", () =>
    Effect.gen(function* () {
      const { bus, accepted } = yield* loopbackBus();
      const read = yield* linux(bus, "low-power");
      const result = yield* read.pipe(Effect.forkScoped);
      yield* Effect.promise(() => accepted);
      const client = bus._connection.stream;
      const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
      yield* TestClock.adjust(1500);
      assert.equal(yield* Fiber.join(result), "true");
      assert.isTrue(client.destroyed);
      yield* Effect.promise(() => closed);
      assert.equal(bus.listenerCount("error"), 1);
    }),
  );

  it.effect("falls back immediately when the peer closes before the handshake", () =>
    Effect.gen(function* () {
      const { bus, accepted } = yield* loopbackBus();
      const read = yield* linux(bus, "low-power");
      const result = yield* read.pipe(Effect.forkScoped);
      const peer = yield* Effect.promise(() => accepted);
      peer.end();
      assert.equal(yield* Fiber.join(result), "true");
      assert.isTrue(bus._connection.stream.destroyed);
    }),
  );

  it.effect("falls back on ECONNREFUSED without advancing the timeout clock", () =>
    Effect.gen(function* () {
      const { bus } = yield* loopbackBus(true);
      const read = yield* linux(bus, "low-power");
      const error = new Promise<NodeJS.ErrnoException>((resolve) => bus.once("error", resolve));
      assert.equal(yield* read, "true");
      const failure = yield* Effect.promise(() => error);
      assert.equal(failure.code, "ECONNREFUSED");
    }),
  );

  it.effect("handles a rejected dbus-next Hello without an unhandled rejection", () =>
    Effect.gen(function* () {
      const { bus, accepted } = yield* loopbackBus();
      const read = yield* linux(bus, "low-power");
      const result = yield* read.pipe(Effect.forkScoped);
      yield* Effect.promise(() => accepted);
      // Feed the transport's decoded error to the real private Hello promise.
      bus._connection.emit(
        "message",
        new Message({
          type: MessageType.ERROR,
          replySerial: "1",
          errorName: "org.freedesktop.DBus.Error.LimitsExceeded",
          body: ["Connection limit reached"],
        }),
      );
      assert.equal(yield* Fiber.join(result), "true");
      assert.isTrue(bus._connection.stream.destroyed);
    }),
  );
});
