import * as NodeNet from "node:net";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { sessionBus, type Message, type MessageBus, Variant } from "dbus-next";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopLowPowerMode from "./DesktopLowPowerMode.ts";

const modern = "org.freedesktop.UPower.PowerProfiles";
const legacy = "net.hadess.PowerProfiles";

const readWith = (connect: () => MessageBus, acpiProfile?: string) =>
  DesktopLowPowerMode.make(connect).pipe(
    Effect.flatMap((mode) => mode.read),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provide(
      FileSystem.layerNoop(
        acpiProfile === undefined ? {} : { readFileString: () => Effect.succeed(acpiProfile) },
      ),
    ),
  );

const fakeBus = (profiles: Record<string, string>) =>
  ({
    on: () => undefined,
    disconnect: () => undefined,
    call: (message: Message) => {
      const profile = profiles[message.destination ?? ""];
      return profile
        ? Promise.resolve({ body: [new Variant("s", profile)] })
        : Promise.reject(new Error("service unavailable"));
    },
  }) as unknown as MessageBus;

const listen = Effect.fnUntraced(function* (onPeer: (peer: NodeNet.Socket) => void) {
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Server>((resume) => {
      const created = NodeNet.createServer(onPeer);
      created.listen(0, "127.0.0.1", () => resume(Effect.succeed(created)));
    }),
    (created) => Effect.sync(() => created.close()),
  );
  const { port } = server.address() as NodeNet.AddressInfo;
  return () => sessionBus({ busAddress: `tcp:host=127.0.0.1,port=${port}` });
});

describe("DesktopLowPowerMode", () => {
  it.effect("prefers the D-Bus profile and treats only ACPI low-power as battery saving", () =>
    Effect.gen(function* () {
      for (const [profiles, acpiProfile, expected] of [
        [{ [modern]: "power-saver", [legacy]: "balanced" }, undefined, "true"],
        [{ [legacy]: "balanced" }, "low-power\n", "false"],
        [{}, "low-power\n", "true"],
        [{}, "quiet\n", "false"],
        [{}, undefined, "unknown"],
      ] as const) {
        assert.equal(yield* readWith(() => fakeBus(profiles), acpiProfile), expected);
      }
    }),
  );

  it.effect("falls back at once when the bus drops the connection", () =>
    Effect.gen(function* () {
      const connect = yield* listen((peer) => peer.resume().end());
      assert.equal(yield* readWith(connect, "low-power"), "true");
    }),
  );

  it.effect("times out on a stalled bus and closes its socket", () =>
    Effect.gen(function* () {
      const accepted = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const connect = yield* listen((peer) => {
        peer.resume().once("close", () => closed.resolve());
        accepted.resolve();
      });
      const result = yield* readWith(connect, "low-power").pipe(Effect.forkScoped);
      yield* Effect.promise(() => accepted.promise);
      yield* TestClock.adjust("1500 millis");
      assert.equal(yield* Fiber.join(result), "true");
      yield* Effect.promise(() => closed.promise);
    }),
  );
});
