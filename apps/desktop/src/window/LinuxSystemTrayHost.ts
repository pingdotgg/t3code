import { Message, MessageType, sessionBus, type MessageBus } from "dbus-next";

const DBUS = "org.freedesktop.DBus";

const TRAY_HOST_SERVICE_NAMES = [
  "org.kde.StatusNotifierWatcher",
  "org.ayatana.indicator.application",
] as const;

function linuxSystemTrayHostIsRegistered(names: ReadonlyArray<string>): boolean {
  return TRAY_HOST_SERVICE_NAMES.some((name) => names.includes(name));
}

/** True when the session bus exposes a host that can show StatusNotifier-style tray icons. */
export async function isLinuxSystemTrayHostAvailable(
  bus: MessageBus = sessionBus(),
): Promise<boolean> {
  const ignoreBusError = () => undefined;
  bus.on("error", ignoreBusError);
  try {
    const reply = await bus.call(
      new Message({
        destination: DBUS,
        path: "/org/freedesktop/DBus",
        interface: DBUS,
        member: "ListNames",
      }),
    );
    if (reply === null || reply.type !== MessageType.METHOD_RETURN) return false;
    const names = reply.body[0] as unknown;
    return Array.isArray(names) && linuxSystemTrayHostIsRegistered(names as ReadonlyArray<string>);
  } catch {
    return false;
  } finally {
    bus.removeListener("error", ignoreBusError);
  }
}
