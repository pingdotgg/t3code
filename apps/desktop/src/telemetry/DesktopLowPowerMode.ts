import type * as NodeNet from "node:net";
import type { HostPowerSnapshot } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { Message, MessageFlag, systemBus, Variant, type MessageBus } from "dbus-next";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

type LowPowerMode = HostPowerSnapshot["lowPowerMode"];
const PROBE_TIMEOUT_MS = 1_500;

// dbus-next only half-closes the stream on disconnect. A stalled peer may
// never close its end, leaving the socket alive after the probe times out.
type PowerBus = MessageBus & {
  readonly _connection?: { readonly stream?: NodeNet.Socket };
};

async function readActiveProfile(connection: PowerBus, signal: AbortSignal) {
  // Transport errors are emitted separately and leave call() pending.
  const failed = Promise.withResolvers<null>();
  const fail = () => failed.resolve(null);
  const stream = connection._connection?.stream;
  connection.once("error", fail);
  stream?.once("end", fail);
  signal.addEventListener("abort", fail);
  try {
    for (const name of ["org.freedesktop.UPower.PowerProfiles", "net.hadess.PowerProfiles"]) {
      const request = new Message({
        destination: name,
        path: "/" + name.replaceAll(".", "/"),
        interface: "org.freedesktop.DBus.Properties",
        member: "Get",
        flags: MessageFlag.NO_AUTO_START,
        signature: "ss",
        body: [name, "ActiveProfile"],
      });
      const reply = await Promise.race([
        connection.call(request).catch(() => undefined),
        failed.promise,
      ]);
      if (reply === null) break;
      const profile = reply?.body[0];
      if (profile instanceof Variant && typeof profile.value === "string") return profile.value;
    }
    return "";
  } finally {
    connection.off("error", fail);
    stream?.off("end", fail);
    signal.removeEventListener("abort", fail);
  }
}

export const make = Effect.fnUntraced(function* (connect: () => MessageBus = systemBus) {
  if ((yield* HostProcess.Platform) !== "linux") return Effect.succeed("unknown" as const);
  const fs = yield* FileSystem.FileSystem;
  let bus: PowerBus | undefined;
  const disconnect = () => {
    const current = bus;
    bus = undefined;
    current?.disconnect();
    current?._connection?.stream?.destroy();
  };
  yield* Effect.addFinalizer(() => Effect.sync(disconnect));

  const activeProfile = Effect.tryPromise({
    try: (signal) => {
      if (!bus) {
        const connection: PowerBus = connect();
        const dropConnection = () => {
          if (bus === connection) disconnect();
        };
        connection.on("error", dropConnection);
        connection._connection?.stream?.once("end", dropConnection);
        bus = connection;
      }
      return readActiveProfile(bus, signal);
    },
    catch: () => undefined,
  }).pipe(
    // dbus-next retains pending reply handlers until a reply arrives.
    Effect.onInterrupt(() => Effect.sync(disconnect)),
    Effect.timeout(PROBE_TIMEOUT_MS),
    Effect.orElseSucceed(() => ""),
  );

  return Effect.gen(function* (): Effect.fn.Return<LowPowerMode> {
    switch (yield* activeProfile) {
      case "power-saver":
        return "true";
      case "balanced":
      case "performance":
        return "false";
    }
    const fallback = yield* fs.readFileString("/sys/firmware/acpi/platform_profile").pipe(
      Effect.timeout(PROBE_TIMEOUT_MS),
      Effect.orElseSucceed(() => ""),
    );
    // Only low-power denotes battery saving. Quiet and cool are separate thermal profiles.
    const value = fallback.trim();
    return value === "" ? "unknown" : value === "low-power" ? "true" : "false";
  });
});
