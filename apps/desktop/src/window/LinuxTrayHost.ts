import { Message, MessageType, sessionBus, type MessageBus } from "dbus-next";
import * as Effect from "effect/Effect";

const PROBE_TIMEOUT = "1 second";

const WATCHER = "org.kde.StatusNotifierWatcher";

/** Runs a check on its own session bus connection. No bus, an error, or no answer in time is false. */
const probe = (check: (bus: MessageBus) => Promise<boolean>) =>
  Effect.acquireUseRelease(
    Effect.try({ try: () => sessionBus(), catch: () => null }),
    (bus) =>
      Effect.tryPromise({
        try: () => {
          // An unreachable bus reports through this event, and leaves the call pending.
          const lost = new Promise<false>((resolve) => bus.on("error", () => resolve(false)));
          return Promise.race([check(bus), lost]);
        },
        catch: () => null,
      }),
    (bus) => Effect.sync(() => bus.disconnect()),
  ).pipe(
    Effect.timeout(PROBE_TIMEOUT),
    Effect.orElseSucceed(() => false),
  );

const readWatcherProperty = async (bus: MessageBus, property: string): Promise<unknown> => {
  const reply = await bus.call(
    new Message({
      destination: WATCHER,
      path: "/StatusNotifierWatcher",
      interface: "org.freedesktop.DBus.Properties",
      member: "Get",
      signature: "ss",
      body: [WATCHER, property],
    }),
  );
  return reply?.type === MessageType.METHOD_RETURN ? reply.body[0]?.value : undefined;
};

const ownsBusName = async (bus: MessageBus, name: string) => {
  const reply = await bus
    .call(
      new Message({
        destination: "org.freedesktop.DBus",
        path: "/org/freedesktop/DBus",
        interface: "org.freedesktop.DBus",
        member: "GetConnectionUnixProcessID",
        signature: "s",
        body: [name],
      }),
    )
    // An item whose app just exited has no owner.
    .catch(() => null);
  return reply?.body[0] === process.pid;
};

/**
 * Whether the desktop shows tray icons right now. Electron creates a Linux tray icon without an
 * error even when nothing displays it. A watcher can also run with no host, so the name being on
 * the bus is not enough.
 */
export const linuxTrayHostAvailable = probe(
  async (bus) => (await readWatcherProperty(bus, "IsStatusNotifierHostRegistered")) === true,
);

/** Whether the tray host lists an icon of this process. */
export const linuxTrayIconRegistered = probe(async (bus) => {
  const items = await readWatcherProperty(bus, "RegisteredStatusNotifierItems");
  if (!Array.isArray(items)) return false;
  // Watchers list "<bus name>/<object path>", with either a well-known or a unique bus name.
  const owned = await Promise.all(
    items.map((item) => ownsBusName(bus, String(item).split("/", 1)[0] ?? "")),
  );
  return owned.includes(true);
});
