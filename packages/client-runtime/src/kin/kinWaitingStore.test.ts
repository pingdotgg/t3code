import type { KinMessage, KinPresence } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  KIN_WAITING_EMPTY,
  kinWaitingAdd,
  kinWaitingChatView,
  type KinWaitingState,
} from "./kinWaiting.ts";
import { createKinWaiting } from "./kinWaitingStore.ts";
import { createKinWaitingWatcher } from "./kinWaitingWatcher.ts";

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

/** One browser's storage, shared by its tabs: a lock and the other tabs' write events. */
const browser = () => {
  let payload: string | null = null;
  let lock: Promise<unknown> = Promise.resolve();
  const tabs = new Set<() => void>();
  const tab = () => {
    let heard: (() => void) | null = null;
    return {
      load: async () => payload,
      save: async (next: string) => {
        payload = next;
        for (const other of tabs) if (other !== heard) other();
      },
      exclusive: <T>(work: () => Promise<T>) => {
        const run = lock.then(work, work);
        lock = run.catch(() => undefined);
        return run;
      },
      onOtherWrite: (changed: () => void) => {
        heard = changed;
        tabs.add(changed);
        return () => void tabs.delete(changed);
      },
      raw: () => payload,
    };
  };
  return { tab };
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

const make = (storage: Parameters<typeof createKinWaiting>[0]["storage"], session = "s-1") =>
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

  it("two tabs: only one wins the claim to send it, and the other does nothing", async () => {
    const shared = browser();
    const left = make(shared.tab(), "s-1");
    const right = make(shared.tab(), "s-2");
    await Promise.all([left.load(), right.load()]);
    left.write(ada, one("a"));
    await left.flushWrites();
    await right.flushWrites();
    expect(right.read(ada).items.map((item) => item.id)).toEqual(["a"]);
    // Both see its run land at once, and both try.
    const won = await Promise.all([left.claim(ada, "a"), right.claim(ada, "a")]);
    expect(won).toEqual([true, false]);
    // The winner sends it; the loser's view drops it while it is on its way, and after.
    await right.flushWrites();
    expect(right.read(ada).items).toEqual([]);
    await left.settle(ada, one("a").items[0]!, true);
    await right.flushWrites();
    expect(right.read(ada).items).toEqual([]);
    expect(JSON.parse(shared.tab().raw()!).records).toEqual([]);
  });

  it("a claimed send that is refused comes back, held, for every tab", async () => {
    const shared = browser();
    const left = make(shared.tab());
    const right = make(shared.tab(), "s-2");
    await Promise.all([left.load(), right.load()]);
    left.write(ada, one("a"));
    await left.flushWrites();
    expect(await left.claim(ada, "a")).toBe(true);
    // Another tab's Remove, before it heard of the claim, doesn't land: the send is on its way.
    right.write(ada, { ...right.read(ada), items: [] });
    await right.flushWrites();
    expect(await right.claim(ada, "a")).toBe(false);
    const failed = { ...one("a").items[0]!, held: "sendFailed" as const, error: "Too long" };
    await left.settle(ada, failed, false);
    await right.flushWrites();
    expect(right.read(ada).items.map((item) => [item.id, item.held])).toEqual([
      ["a", "sendFailed"],
    ]);
    expect(await right.claim(ada, "a")).toBe(true);
  });

  it('reads round one\'s "left the chat" as away', async () => {
    const storage = memory();
    await storage.save(
      JSON.stringify({
        version: 1,
        records: [{ ...ada, ...one("a").items[0]!, held: "left" }],
      }),
    );
    const store = make(storage);
    await store.load();
    expect(store.read(ada).items[0]!.held).toBe("away");
  });
});

describe("one sender", () => {
  const T = (second: number) => `2026-12-01T09:00:${String(second).padStart(2, "0")}.000Z`;
  const working = {
    agentId: "agent-finn",
    wakeupId: "w-1",
    state: "working",
    label: null,
    startedAt: T(10),
    since: T(10),
  } as KinPresence;
  const reply = {
    messageId: "m-15",
    status: "posted",
    author: { _tag: "agent", agentId: "agent-finn" },
    createdAt: T(15),
  } as unknown as KinMessage;
  const direct = { kind: "direct", agentId: "agent-finn" } as const;

  const tab = (storage: ReturnType<ReturnType<typeof browser>["tab"]>, session: string) => {
    const registry = AtomRegistry.make();
    const store = make(storage, session);
    const sent: Array<string> = [];
    const watcher = createKinWaitingWatcher({
      store,
      registry,
      inbox: () =>
        Atom.make(
          AsyncResult.success({
            value: { chats: [], waiting: [] },
            live: true,
            savedAt: null,
          }) as never,
        ),
      connected: () => Atom.make(true),
      send: async (_key, body) => {
        sent.push(body);
        return "queued";
      },
    });
    return { store, watcher, sent };
  };

  it("two tabs: the run lands in one while the other taps Send now; it goes once", async () => {
    const shared = browser();
    const left = tab(shared.tab(), "s-1");
    const right = tab(shared.tab(), "s-2");
    await Promise.all([left.store.load(), right.store.load()]);
    const view = kinWaitingChatView({
      session: "s-1",
      live: true,
      agentId: "agent-finn",
      presence: [working],
      messages: [],
      now: 20_000,
    });
    left.store.write(
      ada,
      kinWaitingAdd(KIN_WAITING_EMPTY, view, { id: "a", body: "first", createdAt: T(12) })!,
    );
    await left.store.flushWrites();
    await right.store.flushWrites();
    expect(right.store.read(ada).items.map((item) => item.id)).toEqual(["a"]);

    const tapped = right.watcher.sendNow(ada, "a");
    left.watcher.show(ada, { chat: direct, live: true, presence: [], messages: [reply] });
    const results = await tapped;
    for (const one of [left, right, left, right]) await one.store.flushWrites();

    expect([...left.sent, ...right.sent]).toEqual(["first"]);
    // The tap lost or won; either way the tab that lost sent nothing.
    expect(right.sent.length === 1).toBe(results);
    expect(JSON.parse(shared.tab().raw()!).records).toEqual([]);
  });
});
