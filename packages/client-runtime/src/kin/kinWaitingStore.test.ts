import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { KIN_WAITING_EMPTY, type KinWaitingState } from "./kinWaiting.ts";
import { createKinWaiting } from "./kinWaitingStore.ts";

const memory = () => {
  let payload: string | null = null;
  return {
    load: async () => payload,
    save: async (next: string) => {
      payload = next;
    },
    raw: () => payload,
  };
};

const one = (id: string): KinWaitingState => ({
  ...KIN_WAITING_EMPTY,
  items: [
    {
      id,
      body: `body ${id}`,
      createdAt: "2026-12-01T09:00:00.000Z",
      session: "s-1",
      held: null,
      error: null,
    },
  ],
});

const make = (storage: ReturnType<typeof memory>, session = "s-1") =>
  createKinWaiting({ registry: AtomRegistry.make(), storage, session, makeId: () => "id" });

const ada = { environmentId: "env-1", personId: "p-ada", chatId: "c-1" };
const ben = { environmentId: "env-1", personId: "p-ben", chatId: "c-1" };
const other = { environmentId: "env-2", personId: "p-ada", chatId: "c-9" };

describe("createKinWaiting", () => {
  it("keeps a chat's messages on this device across a restart, held there", async () => {
    const storage = memory();
    const first = make(storage);
    first.write(ada, one("a"));
    await first.flushWrites();
    const next = make(storage, "s-2");
    await next.load();
    expect(next.read(ada).items.map((item) => [item.id, item.session])).toEqual([["a", "s-1"]]);
    // The watch is memory only: a new session has nothing to wait behind.
    expect(next.read(ada).watch).toBeNull();
  });

  it("drops them on sign-out, unpairing and a cleared chat", async () => {
    const storage = memory();
    const store = make(storage);
    store.write(ada, one("a"));
    store.write(ben, one("b"));
    store.write(other, one("c"));
    await store.keepPerson("env-1", "p-ben");
    expect(store.read(ada).items).toEqual([]);
    expect(store.read(ben).items).toHaveLength(1);
    await store.clearChat("env-1", "c-1");
    expect(store.read(ben).items).toEqual([]);
    await store.clearEnvironment("env-2");
    expect(store.read(other).items).toEqual([]);
    await store.flushWrites();
    expect(JSON.parse(storage.raw()!).records).toEqual([]);
  });
});
