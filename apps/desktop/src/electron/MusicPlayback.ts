import { Message, MessageFlag, MessageType, sessionBus, Variant } from "dbus-next";
import * as Electron from "electron";

const DBUS = "org.freedesktop.DBus";
const MPRIS = "org.mpris.MediaPlayer2";
const PLAYER = `${MPRIS}.Player`;
const PATH = "/org/mpris/MediaPlayer2";
const PROPERTIES = "org.freedesktop.DBus.Properties";

function watchMpris(report: (playing: boolean) => void) {
  const bus = sessionBus();
  type Player = { owner: string | undefined; playing?: boolean };
  const players = new Map<string, Player>();
  const update = () => report([...players.values()].some((player) => player.playing));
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
  const read = async (name: string, owner?: string) => {
    // Chromium advertises our own muted audio as Playing. The renderer tracks it directly.
    if (name === `${MPRIS}.chromium.instance${process.pid}`) return;
    const player: Player = { owner };
    players.set(name, player);
    player.owner ??= (await call("GetNameOwner", name))?.body[0];
    if (!player.owner || players.get(name) !== player) return;
    const reply = await bus.call(
      new Message({
        destination: player.owner,
        path: PATH,
        interface: PROPERTIES,
        member: "Get",
        flags: MessageFlag.NO_AUTO_START,
        signature: "ss",
        body: [PLAYER, "PlaybackStatus"],
      }),
    );
    // A new owner or a status signal supersedes the initial read.
    if (players.get(name) !== player || player.playing !== undefined || !reply) return;
    player.playing = reply.body[0]?.value === "Playing";
    update();
  };
  const ignore = () => undefined;
  bus.on("error", () => {
    players.clear();
    report(false);
  });
  bus.on("message", (message) => {
    if (message.type !== MessageType.SIGNAL) return;
    if (message.sender === DBUS && message.member === "NameOwnerChanged") {
      const [name, , next] = message.body;
      if (players.delete(name)) update();
      if (next) void read(name, next).catch(ignore);
    } else if (message.path === PATH && message.member === "PropertiesChanged") {
      const status = message.body[1]?.PlaybackStatus;
      if (!(status instanceof Variant)) return;
      for (const player of players.values()) {
        if (player.owner === message.sender) player.playing = status.value === "Playing";
      }
      update();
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
      if (name.startsWith(`${MPRIS}.`) && !players.has(name)) void read(name).catch(ignore);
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
