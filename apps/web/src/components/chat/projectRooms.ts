import type { RoomPacket, SharedProjectItem, ProjectConversationPost } from "@t3tools/contracts";
import type { Entry } from "@t3tools/shared/roomEntry";
import { createProjectConversation } from "@t3tools/client-runtime/project-conversation";
import { useSyncExternalStore } from "react";
import { directRoom, type DirectState } from "./directRoom";
import { projectCertificate } from "./roomIdentity";
import { channelFor, dial, relayOrigin, storeLink, type SavedLink } from "./roomRelay";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { SyncState } from "./projectSync";

type Peer = ReturnType<typeof directRoom>;
type Turn = NonNullable<Extract<RoomPacket, { kind: "post" }>["turn"]>;
let roomId = 0;
type Seat = {
  link?: SavedLink;
  id: number;
  peer: Peer;
  viewer: boolean;
  state: DirectState;
  code: string;
  shared: string | undefined;
  remote: SharedProjectItem | null;
  syncState: SyncState;
};
type Snapshot = {
  waiting: SavedLink[];
  active: boolean;
  host: boolean;
  started: boolean;
  selected: number;
  self: number;
  count: number;
  seats: Seat[];
  posts: readonly ProjectConversationPost[];
  archive: "off" | "saving" | "saved" | "error";
  people: Extract<RoomPacket, { kind: "presence" }>["people"];
  author: string;
};
const empty: Snapshot = {
  waiting: [],
  active: false,
  host: false,
  started: false,
  selected: 0,
  self: 0,
  count: 1,
  seats: [],
  posts: [],
  archive: "off",
  people: [],
  author: "",
};
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function publish() {
  for (const listener of listeners) listener();
}
const rooms = new Map<string, ReturnType<typeof createSession>>();
function live(seat: Seat) {
  return seat.state === "connected" || seat.state === "reconnecting";
}

function createSession(
  project: string,
  certificate: RTCCertificate,
  stun: boolean,
  invite?: string,
  viewer = false,
  resume?: SavedLink,
) {
  const calls = new Map<string, ReturnType<typeof dial>>();
  const retries = new Map<string, number>();
  const epoch = SecureRandom.uuidV4Unsafe();
  let localKey: string | undefined;
  let idle: number | undefined;
  let save: ((posts: Snapshot["posts"]) => Promise<boolean>) | undefined;
  let flushTimer: number | undefined;
  let revision = 0;
  function flush() {
    window.clearTimeout(flushTimer);
    flushTimer = undefined;
    if (!save || !snapshot.active) return;
    const version = ++revision;
    void save(snapshot.posts)
      .catch(() => false)
      .then((ok) => {
        if (version === revision && snapshot.active && save && !flushTimer)
          patch({ archive: ok ? "saved" : "error" });
      });
  }
  const host = resume?.host ?? invite === undefined;
  let snapshot = { ...empty, host, active: true };
  let last = 0;
  let next = 1;
  function patch(change: Partial<Snapshot>) {
    snapshot = { ...snapshot, ...change };
    publish();
  }
  function seat(id: number) {
    return snapshot.seats.find((item) => item.id === id);
  }
  function change(id: number, fields: Partial<Seat>) {
    if (seat(id))
      patch({
        seats: snapshot.seats.map((item) => (item.id === id ? { ...item, ...fields } : item)),
      });
  }
  function append(post: Extract<RoomPacket, { kind: "post" }>) {
    if (post.sequence <= last) return;
    last = post.sequence;
    const { turn, member } = post;
    const entry = { author: post.author, prompt: post.prompt, reply: turn?.reply ?? "" };
    const name = turn ? `${member}:${turn.id}` : `${epoch}:${last}`;
    const prior = turn ? snapshot.posts.find((item) => item.name === name) : undefined;
    if (prior && prior.turn?.state !== "live") return;
    const deviceKey = post.deviceKey ?? prior?.deviceKey;
    const item = { entry, name, member, ...(turn && { turn }), ...(deviceKey && { deviceKey }) };
    patch({
      posts: prior
        ? snapshot.posts.map((row) => (row === prior ? item : row))
        : [item, ...snapshot.posts.slice(0, 79)],
    });
    if (save) {
      patch({ archive: "saving" });
      if (turn?.state !== "live") flush();
      else flushTimer ??= window.setTimeout(flush, 1500);
    }
  }
  const hub = createProjectConversation(append, {
    key: () => localKey,
    update: ({ people }) => patch({ people }),
  });
  function typing(active: boolean) {
    window.clearTimeout(idle);
    if (!snapshot.started) return;
    if (host) hub.typing(active);
    else if (!seat(0)?.viewer) {
      try {
        seat(0)?.peer.send({ kind: "typing", active });
      } catch {
        return;
      }
    }
    if (active) idle = window.setTimeout(() => typing(false), 3000);
  }
  function close() {
    for (const call of calls.values()) call.close();
    for (const timer of retries.values()) window.clearTimeout(timer);
    calls.clear();
    retries.clear();
    if (flushTimer) flush();
    save = undefined;
    window.clearTimeout(idle);
    const previous = snapshot.seats;
    snapshot = empty;
    for (const item of previous) item.peer.close();
    publish();
  }
  function remove(id: number) {
    const item = seat(id);
    if (!item) return;
    if (!host || !snapshot.started) {
      close();
      return;
    }
    const seats = snapshot.seats.filter((s) => s.id !== id);
    patch({
      seats,
      selected: snapshot.selected === id ? (seats.find(live)?.id ?? 0) : snapshot.selected,
      count: 1 + seats.filter(live).length,
    });
    item.peer.close();
    hub.remove(id);
  }
  function stopDial(link: SavedLink) {
    calls.get(link.channel)?.close();
    calls.delete(link.channel);
    window.clearTimeout(retries.get(link.channel));
    retries.delete(link.channel);
    patch({ waiting: snapshot.waiting.filter((row) => row.channel !== link.channel) });
  }
  function reconnect(link: SavedLink) {
    if (
      !snapshot.active ||
      host !== link.host ||
      calls.has(link.channel) ||
      snapshot.seats.some((s) => s.link?.channel === link.channel)
    )
      return;
    patch({ waiting: [...snapshot.waiting, link] });
    const call = dial(
      link,
      (code) => {
        if (!snapshot.seats.some((row) => row.link === link)) {
          try {
            connect(false, link, code);
          } catch {
            return;
          }
        }
      },
      (code) => {
        const current = snapshot.seats.find((row) => row.link === link);
        if (current?.state === "invite") void current.peer.accept(code).catch(() => undefined);
      },
    );
    calls.set(link.channel, call);
    if (host) connect(link.viewer, link);
  }
  function connect(readonly: boolean, link?: SavedLink, offer = link ? undefined : invite) {
    const id = host ? next++ : 0;
    const peer = directRoom({
      certificate,
      ...(offer === undefined ? {} : { invite: offer }),
      ...(link && { pinned: link.remote }),
      stun: link?.stun ?? stun,
      viewer: readonly,
      status(state, code) {
        const current = seat(id);
        if (!current || current.peer !== peer) return;
        if (state === "ended") {
          if (current.link) {
            const saved = current.link;
            stopDial(saved);
            const seats = snapshot.seats.filter((s) => s.id !== id);
            patch({
              seats,
              count: 1 + seats.filter(live).length,
              selected: snapshot.selected === id ? (seats.find(live)?.id ?? 0) : snapshot.selected,
              waiting: [...snapshot.waiting, saved],
            });
            if (host) hub.remove(id);
            else {
              last = 0;
              patch({ self: 0, people: [], started: false });
            }
            retries.set(
              saved.channel,
              window.setTimeout(() => {
                stopDial(saved);
                reconnect(saved);
              }, 1500),
            );
            return;
          }
          remove(id);
          return;
        }
        change(id, { state, code: code ?? "" });
        if (link && code) calls.get(link.channel)?.signal(code);
        if (state === "connected" && !live(current)) {
          localKey = peer.localKey();
          const deviceKey = peer.remoteKey();
          if (
            !localKey ||
            !deviceKey ||
            (link && (localKey !== link.local || deviceKey !== link.remote))
          ) {
            if (link) stopDial(link);
            remove(id);
            return;
          }
          if (link) stopDial(link);
          patch({ started: true, selected: snapshot.selected || id });
          if (host) {
            patch({ count: 1 + snapshot.seats.filter(live).length });
            hub.join(id, { deviceKey, viewer: readonly, send: peer.send, drop: () => remove(id) });
          }
        }
      },
      syncState: (syncState) => change(id, { syncState }),
      folder: (remote) => change(id, { remote }),
      receive(packet) {
        const current = seat(id);
        if (!current || (host && !live(current))) return;
        if (host) {
          hub.receive(id, packet);
          return;
        }
        if (packet.kind === "membership") {
          patch({ self: packet.member, count: packet.count });
          change(id, { viewer: packet.viewer });
        } else if (packet.kind === "presence" && packet.people[0]?.deviceKey === peer.remoteKey())
          patch({ people: packet.people });
        else if (packet.kind === "post") append(packet);
      },
    });
    patch({
      seats: [
        ...snapshot.seats,
        {
          id,
          ...(link && { link }),
          peer,
          viewer: readonly,
          state: "preparing",
          code: "",
          shared: undefined,
          remote: null,
          syncState: { phase: "off", names: [] },
        },
      ],
    });
  }
  if (resume) reconnect(resume);
  else connect(host && viewer);
  return {
    id: ++roomId,
    typing,
    reconnect,
    async remember(id: number, relay: string) {
      const row = seat(id);
      const remote = row?.peer.remoteKey();
      if (!localKey || !row || !remote || !live(row)) throw new Error("Unavailable");
      const link = {
        host,
        local: localKey,
        remote,
        viewer: row.viewer,
        channel: await channelFor(row.peer.inviteId),
        relay: relayOrigin(relay),
        stun,
      };
      if (seat(id)?.peer !== row.peer) throw new Error("Disconnected");
      storeLink(project, link);
      change(id, { link });
    },
    forget(link: SavedLink) {
      storeLink(project, link, true);
      stopDial(link);
      const row = snapshot.seats.find((item) => item.link?.channel === link.channel);
      if (row) remove(row.id);
      else if (!snapshot.started && !snapshot.waiting.length) close();
    },
    stopArchive() {
      window.clearTimeout(flushTimer);
      flushTimer = undefined;
      save = undefined;
      revision++;
      patch({ archive: "off" });
    },
    restore(posts: Snapshot["posts"], persist: NonNullable<typeof save>) {
      if (!snapshot.active) return;
      save = persist;
      const names = new Set(snapshot.posts.map((item) => item.name));
      patch({
        posts: [
          ...snapshot.posts,
          ...posts
            .filter((item) => !names.has(item.name))
            .map((item) =>
              item.turn?.state === "live"
                ? { ...item, turn: { ...item.turn, state: "stopped" as const } }
                : item,
            ),
        ].slice(0, 80),
      });
      patch({ archive: "saving" });
      flush();
    },
    snapshot: () => snapshot,
    close,
    remove(id: number) {
      const row = seat(id);
      if (row?.link) storeLink(project, row.link, true);
      remove(id);
    },
    invite(viewOnly: boolean) {
      if (host && snapshot.started && !snapshot.seats.some((item) => !live(item)))
        connect(viewOnly);
    },
    select(id: number) {
      if (snapshot.seats.some((s) => s.id === id && live(s))) patch({ selected: id });
    },
    setShared: (id: number, shared: string | undefined) => change(id, { shared }),
    setAuthor: (author: string) => patch({ author }),
    send(entry: Entry, turn?: Turn) {
      if (!snapshot.started || (snapshot.count < 2 && turn?.state !== "stopped"))
        throw new Error("Disconnected");
      const message = { author: entry.author, prompt: entry.prompt, ...(turn && { turn }) };
      if (host) {
        hub.publish(message);
        return;
      }
      const owner = seat(0);
      if (!owner || owner.viewer || !snapshot.self) throw new Error("Cannot post");
      owner.peer.send({ kind: "submit", ...message });
    },
  };
}

export function useProjectRoom(key: string) {
  const current = useSyncExternalStore(subscribe, () => rooms.get(key)?.snapshot());
  const otherCount = useSyncExternalStore(
    subscribe,
    () => Array.from(rooms).filter(([id, room]) => id !== key && room.snapshot().active).length,
  );
  function leaveOthers() {
    for (const [id, session] of rooms) {
      if (id === key) continue;
      rooms.delete(id);
      session.close();
    }
    publish();
  }
  const session = useSyncExternalStore(subscribe, () => rooms.get(key));
  const data = current ?? empty;
  const members = data.seats.filter(live);
  const pending = data.seats.find((item) => !item.link && !live(item));
  const selected = members.find((item) => item.id === data.selected);
  const state: DirectState | undefined = !current
    ? undefined
    : !data.active
      ? "ended"
      : data.started
        ? (selected?.state ?? "connected")
        : data.waiting.length
          ? "connecting"
          : pending?.state;
  async function start(stun: boolean, invite?: string, viewer = false, resume?: SavedLink) {
    const certificate = await projectCertificate(key);
    if (rooms.get(key)?.snapshot().active) throw new Error("Already connected");
    rooms.set(key, createSession(key, certificate, stun, invite, viewer, resume));
    publish();
  }
  function leave() {
    if (rooms.get(key) !== session) return;
    rooms.delete(key);
    session?.close();
    publish();
  }
  return {
    ...data,
    connection: session,
    otherCount,
    leaveOthers,
    start,
    leave,
    state,
    members,
    pending,
    selectedSeat: selected,
    viewer: !data.host && (!data.self || selected?.viewer === true),
    peer: selected?.peer ?? (!data.started ? pending?.peer : undefined),
    outgoing: pending?.code ?? "",
    shared: selected?.shared,
    remote: selected?.remote ?? null,
    syncState: selected?.syncState ?? { phase: "off", names: [] },
    setShared: (shared: string | undefined) => {
      if (selected) session?.setShared(selected.id, shared);
    },
    setAuthor: (author: string) => session?.setAuthor(author),
    select: (id: number) => session?.select(id),
    remove: (id: number) => session?.remove(id),
    invite: (viewer: boolean) => session?.invite(viewer),
    send: (entry: Entry) => {
      if (!session) throw new Error("Disconnected");
      session.send(entry);
    },
  };
}
