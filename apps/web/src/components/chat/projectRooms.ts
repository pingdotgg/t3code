import type { RoomPacket, SharedProjectItem } from "@t3tools/contracts";
import type { Entry } from "@t3tools/shared/roomEntry";
import { createProjectConversation } from "@t3tools/client-runtime/project-conversation";
import { useSyncExternalStore } from "react";
import { directRoom, type DirectState } from "./directRoom";
import type { SyncState } from "./projectSync";

type Peer = ReturnType<typeof directRoom>;
type Turn = NonNullable<Extract<RoomPacket, { kind: "post" }>["turn"]>;
let roomId = 0;
type Seat = {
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
  active: boolean;
  host: boolean;
  started: boolean;
  selected: number;
  self: number;
  count: number;
  seats: Seat[];
  posts: { entry: Entry; name: string; member: number; turn?: Turn }[];
  author: string;
};
const empty: Snapshot = {
  active: false,
  host: false,
  started: false,
  selected: 0,
  self: 0,
  count: 1,
  seats: [],
  posts: [],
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

function createSession(stun: boolean, invite?: string, viewer = false) {
  const host = invite === undefined;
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
    const name = turn ? `${member}:${turn.id}` : String(last);
    const prior = turn ? snapshot.posts.find((item) => item.name === name) : undefined;
    if (prior && prior.turn?.state !== "live") return;
    const item = { entry, name, member, ...(turn && { turn }) };
    patch({
      posts: prior
        ? snapshot.posts.map((row) => (row === prior ? item : row))
        : [item, ...snapshot.posts.slice(0, 79)],
    });
  }
  const hub = createProjectConversation(append);
  function close() {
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
  function connect(readonly: boolean) {
    const id = host ? next++ : 0;
    const peer = directRoom({
      ...(invite === undefined ? {} : { invite }),
      stun,
      viewer: readonly,
      status(state, code) {
        const current = seat(id);
        if (!current) return;
        if (state === "ended") {
          remove(id);
          return;
        }
        change(id, { state, code: code ?? "" });
        if (state === "connected" && !live(current)) {
          patch({ started: true, selected: snapshot.selected || id });
          if (host) {
            patch({ count: 1 + snapshot.seats.filter(live).length });
            hub.join(id, { viewer: readonly, send: peer.send, drop: () => remove(id) });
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
        } else if (packet.kind === "post") append(packet);
      },
    });
    patch({
      seats: [
        ...snapshot.seats,
        {
          id,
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
  connect(host && viewer);
  return {
    id: ++roomId,
    snapshot: () => snapshot,
    close,
    remove,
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
  const pending = data.seats.find((item) => !live(item));
  const selected = members.find((item) => item.id === data.selected);
  const state: DirectState | undefined = !current
    ? undefined
    : !data.active
      ? "ended"
      : data.started
        ? (selected?.state ?? "connected")
        : pending?.state;
  function start(stun: boolean, invite?: string, viewer = false) {
    if (rooms.get(key)?.snapshot().active) throw new Error("Already connected");
    rooms.set(key, createSession(stun, invite, viewer));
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
