import { Message, MessageFlag, MessageType, sessionBus, Variant } from "dbus-next";
import * as Electron from "electron";

const DBUS = "org.freedesktop.DBus";
const MPRIS = "org.mpris.MediaPlayer2";
const PLAYER = `${MPRIS}.Player`;
const PATH = "/org/mpris/MediaPlayer2";
const PROPERTIES = "org.freedesktop.DBus.Properties";

function watchMpris(report: (playing: boolean) => void) {
  const bus = sessionBus();
  const players = new Map<string, boolean>();
  const update = (owner: string, playing: boolean) => {
    players.set(owner, playing);
    report([...players.values()].includes(true));
  };
  const call = (member: string, ...body: string[]) =>
    bus.call(
      new Message({
        destination: DBUS,
        path: "/org/freedesktop/DBus",
        interface: DBUS,
        member,
        signature: "s".repeat(body.length),
        body,
      }),
    );
  const read = async (owner: string) => {
    const reply = await bus.call(
      new Message({
        destination: owner,
        path: PATH,
        interface: PROPERTIES,
        member: "Get",
        flags: MessageFlag.NO_AUTO_START,
        signature: "ss",
        body: [PLAYER, "PlaybackStatus"],
      }),
    );
    // A newer status signal can arrive before the initial read completes.
    if (reply && !players.has(reply.sender))
      update(reply.sender, reply.body[0]?.value === "Playing");
  };
  const ignore = () => undefined;
  bus.on("error", () => report(false));
  bus.on("message", (message) => {
    if (message.type !== MessageType.SIGNAL) return;
    if (message.sender === DBUS && message.member === "NameOwnerChanged") {
      const [, previous, next] = message.body;
      if (players.delete(previous)) report([...players.values()].includes(true));
      if (next) void read(next).catch(ignore);
    } else if (message.path === PATH && message.member === "PropertiesChanged") {
      const status = message.body[1]?.PlaybackStatus;
      if (status instanceof Variant) update(message.sender, status.value === "Playing");
    }
  });
  const start = async () => {
    await call(
      "AddMatch",
      `type='signal',sender='${DBUS}',member='NameOwnerChanged',arg0namespace='${MPRIS}'`,
    );
    await call(
      "AddMatch",
      `type='signal',path='${PATH}',interface='${PROPERTIES}',member='PropertiesChanged',arg0='${PLAYER}'`,
    );
    const names = await call("ListNames");
    for (const name of names?.body[0] ?? []) {
      if (name.startsWith(`${MPRIS}.`)) void read(name).catch(ignore);
    }
  };
  void start().catch(ignore);
  return () => bus.disconnect();
}

export function watchMusicPlayback(platform: NodeJS.Platform, report: (playing: boolean) => void) {
  if (platform === "linux") {
    try {
      return watchMpris(report);
    } catch {
      // A session bus is optional, e.g. on a minimal window manager.
      return;
    }
  }
  if (platform !== "darwin") return;
  const playing = new Set<string>();
  const subscriptions = [
    "com.apple.Music.playerInfo",
    "com.spotify.client.PlaybackStateChanged",
  ].map((name) =>
    Electron.systemPreferences.subscribeNotification(name, (_, info) => {
      if (info["Player State"] === "Playing") playing.add(name);
      else playing.delete(name);
      report(playing.size > 0);
    }),
  );
  return () => {
    for (const id of subscriptions) Electron.systemPreferences.unsubscribeNotification(id);
  };
}
