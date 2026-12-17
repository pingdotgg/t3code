import type { SharedProjectItem } from "@t3tools/contracts";
import type { Entry } from "@t3tools/shared/roomEntry";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { useSyncExternalStore } from "react";
import { directRoom, type DirectState } from "./directRoom";
import type { SyncState } from "./projectSync";

type Peer = ReturnType<typeof directRoom>;
type Session = {
  peer?: Peer;
  state?: DirectState;
  outgoing: string;
  shared: string | undefined;
  remote: SharedProjectItem | null;
  syncState: SyncState;
  posts: { entry: Entry; name: string }[];
  author: string;
};
const empty: Session = {
  outgoing: "",
  shared: undefined,
  remote: null,
  syncState: { phase: "off", names: [] },
  posts: [],
  author: "",
};
const rooms = new Map<string, Session>();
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
function update(key: string, peer: Peer, patch: Partial<Session>) {
  const current = rooms.get(key);
  if (current?.peer !== peer) return;
  rooms.set(key, { ...current, ...patch });
  publish();
}

export function useProjectRoom(key: string) {
  const current = useSyncExternalStore(subscribe, () => rooms.get(key) ?? empty);
  const otherCount = useSyncExternalStore(
    subscribe,
    () => Array.from(rooms).filter(([id, room]) => id !== key && room.peer).length,
  );
  function leaveOthers() {
    for (const [id, session] of rooms) {
      if (id === key || !session.peer) continue;
      rooms.delete(id);
      session.peer.close();
    }
    publish();
  }
  function append(peer: Peer, entry: Entry) {
    const item = { entry, name: SecureRandom.uuidV7Unsafe() };
    update(key, peer, { posts: [item, ...(rooms.get(key)?.posts.slice(0, 79) ?? [])] });
  }
  function start(stun: boolean, invite?: string) {
    if (rooms.get(key)?.peer) throw new Error("Already connected");
    const peer: Peer = directRoom({
      ...(invite === undefined ? {} : { invite }),
      stun,
      status(state, code) {
        if (state === "ended") {
          if (rooms.get(key)?.peer === peer) {
            rooms.set(key, { ...empty, state });
            publish();
          }
        } else update(key, peer, { state, outgoing: code ?? "" });
      },
      syncState: (syncState) => update(key, peer, { syncState }),
      folder: (remote) => update(key, peer, { remote }),
      receive: (entry) => append(peer, entry),
    });
    rooms.set(key, { ...empty, state: "preparing", peer });
    publish();
  }
  function leave() {
    if (rooms.get(key)?.peer !== current.peer) return;
    rooms.delete(key);
    current.peer?.close();
    publish();
  }
  return {
    ...current,
    otherCount,
    leaveOthers,
    start,
    leave,
    setShared: (shared: string | undefined) => {
      if (current.peer) update(key, current.peer, { shared });
    },
    setAuthor: (author: string) => {
      if (current.peer) update(key, current.peer, { author });
    },
    send: (entry: Entry) => {
      if (!current.peer || rooms.get(key)?.peer !== current.peer) throw new Error("Disconnected");
      current.peer.send(entry);
      append(current.peer, entry);
    },
  };
}
