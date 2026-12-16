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
  bus?: MessageBus,
): Promise<boolean> {
  let activeBus: MessageBus;
  try {
    activeBus = bus ?? sessionBus();
  } catch {
    return false;
  }
  const ignoreBusError = () => undefined;
  activeBus.on("error", ignoreBusError);
  try {
    const reply = await activeBus.call(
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
    activeBus.removeListener("error", ignoreBusError);
  }
}
