import { createKinWaiting } from "@t3tools/client-runtime/kin/kinWaitingStore";

import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";

const WAITING_KEY = "t3code:kin:waiting";
/** Each open window holds its session's lock for its life; the browser lets go when it closes. */
const SESSION_LOCK = `${WAITING_KEY}:session:`;
const locks = typeof navigator === "undefined" ? undefined : navigator.locks;

/** Messages waiting for an agent's reply, in this browser's own storage only. */
export const kinWaiting = createKinWaiting({
  registry: appAtomRegistry,
  storage: {
    load: async () => {
      try {
        return window.localStorage.getItem(WAITING_KEY);
      } catch {
        return null;
      }
    },
    save: async (payload) => {
      window.localStorage.setItem(WAITING_KEY, payload);
    },
    // Tabs share it: one at a time reads and writes, so only one claims a message to send.
    exclusive: (work) => (locks === undefined ? work() : locks.request(WAITING_KEY, work)),
    onOtherWrite: (changed) => {
      const heard = (event: StorageEvent) => {
        if (event.key === WAITING_KEY || event.key === null) changed();
      };
      window.addEventListener("storage", heard);
      return () => window.removeEventListener("storage", heard);
    },
    ...(locks === undefined
      ? {}
      : {
          liveness: {
            hold: (session: string) =>
              void locks.request(SESSION_LOCK + session, () => new Promise<never>(() => {})),
            alive: async () => {
              const { held = [] } = await locks.query();
              return new Set(
                held.flatMap(({ name }) =>
                  name?.startsWith(SESSION_LOCK) === true ? [name.slice(SESSION_LOCK.length)] : [],
                ),
              );
            },
            // Granted only once the window holding it is gone; let go at once.
            whenGone: (session: string) =>
              locks.request(SESSION_LOCK + session, { mode: "shared" }, async () => {}),
          },
        }),
  },
  // A reload is a new session: what waited reads as held.
  session: randomUUID(),
  makeId: randomUUID,
});
