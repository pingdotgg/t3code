import { createKinWaiting } from "@t3tools/client-runtime/kin/kinWaitingStore";

import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";

const WAITING_KEY = "t3code:kin:waiting";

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
    exclusive: (work) =>
      typeof navigator !== "undefined" && navigator.locks !== undefined
        ? navigator.locks.request(WAITING_KEY, work)
        : work(),
    onOtherWrite: (changed) => {
      const heard = (event: StorageEvent) => {
        if (event.key === WAITING_KEY || event.key === null) changed();
      };
      window.addEventListener("storage", heard);
      return () => window.removeEventListener("storage", heard);
    },
  },
  // A reload is a new session: what waited reads as held.
  session: randomUUID(),
  makeId: randomUUID,
});
