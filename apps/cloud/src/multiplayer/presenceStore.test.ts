import { describe, expect, it } from "vite-plus/test";

import { PRESENCE_LIMITS, type PresenceEntry, PresenceStore } from "./presenceStore.ts";

const entry = (changes: Partial<PresenceEntry> = {}): PresenceEntry => ({
  orgId: "org",
  environmentId: "env",
  threadId: "thread",
  userId: "user",
  sessionId: "session",
  state: "viewing",
  deviceLabel: undefined,
  updatedAt: 0,
  ...changes,
});
const sessionsIn = (store: PresenceStore, now = 0, thread = entry()) =>
  store.ofThread(thread, now).map(({ sessionId }) => sessionId);

describe("PresenceStore", () => {
  it("forgets whoever is silent for 45 seconds, and leaves nothing behind", () => {
    const store = new PresenceStore();
    store.put(entry({ sessionId: "a" }));
    store.put(entry({ sessionId: "b", updatedAt: 10_000 }));
    expect(sessionsIn(store, 44_999)).toEqual(["a", "b"]);
    store.put(entry({ sessionId: "a", updatedAt: 44_999, state: "typing" }));
    expect(store.ofThread(entry(), 55_000)).toMatchObject([{ sessionId: "a", state: "typing" }]);
    store.sweep(89_999);
    expect([store.size, store.groupCount]).toEqual([0, 0]);
  });

  it("keeps orgs and machines with the same ids apart", () => {
    const store = new PresenceStore();
    store.put(entry());
    expect(sessionsIn(store, 0, entry({ orgId: "other" }))).toEqual([]);
    expect(sessionsIn(store, 0, entry({ environmentId: "other" }))).toEqual([]);
    store.remove(entry({ orgId: "other" }), "session");
    expect(sessionsIn(store)).toEqual(["session"]);
    store.remove(entry(), "session");
    expect([store.size, store.groupCount]).toEqual([0, 0]);
  });

  it("drops the longest silent past each limit, and nobody else's for one person's", () => {
    const store = new PresenceStore();
    const { user, thread, org, total } = PRESENCE_LIMITS;
    for (let n = 0; n <= thread; n++) store.put(entry({ userId: `u${n}`, sessionId: `s${n}` }));
    const present = sessionsIn(store);
    expect(present).toHaveLength(thread);
    expect(present).not.toContain("s0");

    for (let n = 0; n < user * 3; n++) store.put(entry({ userId: "greedy", threadId: `t${n}` }));
    expect(store.size).toBe(thread + user);
    expect(sessionsIn(store)).toEqual(present);

    const fill = (orgId: string) => {
      for (let n = 0; n < org + 5; n++) {
        store.put(entry({ orgId, userId: `${orgId}${n}`, threadId: `t${n}` }));
      }
    };
    fill("org-1");
    expect(store.size).toBe(thread + user + org);
    for (let n = 2; n <= 6; n++) fill(`org-${n}`);
    expect(store.size).toBe(total);
    expect(sessionsIn(store)).toEqual([]);
  });
});
