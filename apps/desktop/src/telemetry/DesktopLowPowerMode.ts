import type * as NodeNet from "node:net";
import type { HostPowerSnapshot } from "@t3tools/contracts/background";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { MessageBus } from "dbus-next";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

type DbusNextModule = typeof import("dbus-next");
let dbusNextPromise: Promise<DbusNextModule> | undefined;
const loadDbusNext = () => (dbusNextPromise ??= import("dbus-next"));

type LowPowerMode = HostPowerSnapshot["lowPowerMode"];

const PROBE_TIMEOUT_MS = 1_500;
const PROFILE_SERVICES = ["org.freedesktop.UPower.PowerProfiles", "net.hadess.PowerProfiles"];
const ACPI_PROFILE_PATH = "/sys/firmware/acpi/platform_profile";

export class DesktopLowPowerMode extends Context.Service<
  DesktopLowPowerMode,
  { readonly read: Effect.Effect<LowPowerMode> }
>()("@t3tools/desktop/telemetry/DesktopLowPowerMode") {}

// dbus-next only half-closes its stream on disconnect, so a stalled peer would keep the socket open.
type PowerBus = MessageBus & {
  readonly _connection?: { readonly stream?: NodeNet.Socket };
};

function openBus(connect: () => MessageBus) {
  const bus: PowerBus = connect();
  // Transport failures are emitted on the bus and leave call() pending.
  const lost = new Promise<null>((resolve) => {
    bus.on("error", () => resolve(null));
    bus._connection?.stream?.once("end", () => resolve(null));
  });
  return { bus, lost };
}

function closeBus({ bus }: ReturnType<typeof openBus>) {
  bus.disconnect();
  bus._connection?.stream?.destroy();
}

async function readActiveProfile({ bus, lost }: ReturnType<typeof openBus>, dbus: DbusNextModule) {
  for (const name of PROFILE_SERVICES) {
    const request = new dbus.Message({
      destination: name,
      path: `/${name.replaceAll(".", "/")}`,
      interface: "org.freedesktop.DBus.Properties",
      member: "Get",
      flags: dbus.MessageFlag.NO_AUTO_START,
      signature: "ss",
      body: [name, "ActiveProfile"],
    });
    const reply = await Promise.race([bus.call(request).catch(() => undefined), lost]);
    if (reply === null) return null;
    const profile: unknown = reply?.body[0];
    if (profile instanceof dbus.Variant && typeof profile.value === "string") return profile.value;
  }
  return null;
}

export const make = Effect.fnUntraced(function* (connect?: () => MessageBus) {
  if ((yield* HostProcess.Platform) !== "linux") {
    return DesktopLowPowerMode.of({ read: Effect.succeed("unknown") });
  }
  const fs = yield* FileSystem.FileSystem;

  const activeProfile = Effect.promise(loadDbusNext).pipe(
    Effect.flatMap((dbus) =>
      Effect.acquireUseRelease(
        Effect.try({ try: () => openBus(connect ?? dbus.systemBus), catch: () => null }),
        (connection) =>
          connection === null
            ? Effect.succeed(null)
            : Effect.promise(() => readActiveProfile(connection, dbus)),
        (connection) =>
          connection === null ? Effect.void : Effect.sync(() => closeBus(connection)),
      ),
    ),
    Effect.timeout(PROBE_TIMEOUT_MS),
    Effect.orElseSucceed(() => null),
  );
  const acpiProfile = fs.readFileString(ACPI_PROFILE_PATH).pipe(
    Effect.map((profile) => profile.trim()),
    Effect.orElseSucceed(() => ""),
  );

  // Untraced: this is polled for the life of the app.
  const read = Effect.gen(function* (): Effect.fn.Return<LowPowerMode> {
    switch (yield* activeProfile) {
      case "power-saver":
        return "true";
      case "balanced":
      case "performance":
        return "false";
    }
    const profile = yield* acpiProfile;
    if (profile === "") return "unknown";
    // "quiet" and "cool" are thermal profiles, not battery saving.
    return profile === "low-power" ? "true" : "false";
  });

  return DesktopLowPowerMode.of({ read });
});

export const layer = Layer.effect(DesktopLowPowerMode, make());
