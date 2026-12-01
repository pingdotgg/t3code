import type { KinMessage, KinPresence } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  KIN_WAITING_EMPTY,
  kinWaitingAdd,
  kinWaitingChatView,
  kinWaitingRows,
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

/** This device's storage, refusing every save while `failing` (full, or the browser says no). */
const faulty = () => {
  const inner = memory();
  const control = { failing: false };
  return {
    control,
    load: inner.load,
    save: async (next: string) => {
      if (control.failing) throw new Error("QuotaExceededError");
      await inner.save(next);
    },
    raw: inner.raw,
  };
};

/**
 * One browser's storage, shared by its tabs: a lock, the other tabs' write events, and which
 * tabs are open (a Web Lock each holds for its session). `locks: false` is a browser without them.
 */
const browser = (locks = true) => {
  let payload: string | null = null;
  let lock: Promise<unknown> = Promise.resolve();
  const tabs = new Set<() => void>();
  const open = new Set<string>();
  const gone = new Map<string, Array<() => void>>();
  /** A tab closes or crashes: its session's lock is let go. */
  const close = (session: string) => {
    open.delete(session);
    for (const heard of gone.get(session) ?? []) heard();
    gone.delete(session);
  };
  const liveness = {
    hold: (session: string) => void open.add(session),
    alive: async () => new Set(open),
    whenGone: (session: string) =>
      new Promise<void>((resolve) => {
        if (!open.has(session)) return resolve();
        gone.set(session, [...(gone.get(session) ?? []), resolve]);
      }),
  };
  /** Holds the lock, as another tab mid-write would; returns how to let go. */
  const hold = () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    lock = lock.then(() => held);
    return release;
  };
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
      ...(locks ? { liveness } : {}),
    };
  };
  return { tab, hold, close };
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
    expect(won).toEqual(["won", "lost"]);
    // Already claimed here is not a fresh win either.
    expect(await left.claim(ada, "a")).toBe("lost");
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
    expect(await left.claim(ada, "a")).toBe("won");
    // Another tab's Remove, before it heard of the claim, doesn't land: the send is on its way.
    right.write(ada, { ...right.read(ada), items: [] });
    await right.flushWrites();
    expect(await right.claim(ada, "a")).toBe("lost");
    const failed = { ...one("a").items[0]!, held: "sendFailed" as const, error: "Too long" };
    await left.settle(ada, failed, false);
    await right.flushWrites();
    expect(right.read(ada).items.map((item) => [item.id, item.held])).toEqual([
      ["a", "sendFailed"],
    ]);
    expect(await right.claim(ada, "a")).toBe("won");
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

const registryCount = (
  side: { readonly store: ReturnType<typeof make>; readonly registry: AtomRegistry.AtomRegistry },
  key: typeof ada,
) => side.registry.get(side.store.countAtom(key));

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

  const tab = (
    storage: ReturnType<ReturnType<typeof browser>["tab"]>,
    session: string,
    /** The outbox's answer for a body; "queued" when left out. */
    answer: (body: string) => "queued" | "full" = () => "queued",
  ) => {
    const registry = AtomRegistry.make();
    const store = createKinWaiting({ registry, storage, session, makeId: () => "id" });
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
        const result = answer(body);
        if (result === "queued") sent.push(body);
        return result;
      },
    });
    return { store, watcher, sent, registry };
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

  it("a wait that can't be saved is refused, and nothing shows as waiting", async () => {
    const storage = faulty();
    const { store } = tab(storage as never, "s-1");
    await store.load();
    storage.control.failing = true;
    const view = kinWaitingChatView({
      session: "s-1",
      live: true,
      agentId: "agent-finn",
      presence: [working],
      messages: [],
      now: 20_000,
    });
    const message = { id: "a", body: "first", createdAt: T(12) };
    const added = await store.add(ada, message.id, (current) =>
      kinWaitingAdd(current, view, message),
    );
    expect(added).toBe("notSaved");
    expect(store.read(ada).items).toEqual([]);
    // Once storage takes it, it waits.
    storage.control.failing = false;
    expect(
      await store.add(ada, message.id, (current) => kinWaitingAdd(current, view, message)),
    ).toBe("added");
    expect(store.read(ada).items.map((item) => item.id)).toEqual(["a"]);
    expect(JSON.parse(storage.raw()!).records).toHaveLength(1);
  });

  it("a later save that fails leaves the message in sight, held, and sends nothing", async () => {
    const storage = faulty();
    const one_ = tab(storage as never, "s-1");
    await one_.store.load();
    const view = kinWaitingChatView({
      session: "s-1",
      live: true,
      agentId: "agent-finn",
      presence: [working],
      messages: [],
      now: 20_000,
    });
    const message = { id: "a", body: "first", createdAt: T(12) };
    await one_.store.add(ada, message.id, (current) => kinWaitingAdd(current, view, message));
    // Storage fails just as the run lands: the claim to send it can't be written.
    storage.control.failing = true;
    one_.watcher.show(ada, { chat: direct, live: true, presence: [], messages: [reply] });
    await one_.store.flushWrites();
    await one_.store.flushWrites();
    expect(one_.sent).toEqual([]);
    expect(one_.store.read(ada).items.map((item) => [item.id, item.held])).toEqual([
      ["a", "notSaved"],
    ]);
  });

  it("two tabs: an Edit that loses to a Send now does nothing", async () => {
    const shared = browser();
    const left = tab(shared.tab(), "s-1");
    const right = tab(shared.tab(), "s-2");
    await Promise.all([left.store.load(), right.store.load()]);
    const stopped = { ...one("a").items[0]!, held: "stopped" as const };
    left.store.write(ada, { ...KIN_WAITING_EMPTY, items: [stopped] });
    await left.store.flushWrites();
    await right.store.flushWrites();
    expect(right.store.read(ada).items.map((item) => item.id)).toEqual(["a"]);

    // Send now in one tab takes the claim first; the other's Edit and Remove come after.
    const release = shared.hold();
    const sending = left.watcher.sendNow(ada, "a");
    const edited = right.watcher.take(ada, "a");
    const removed = right.watcher.remove(ada, "a");
    // Until the claim settles, nothing changes on the losing tab's screen.
    expect(right.store.read(ada).items.map((item) => item.id)).toEqual(["a"]);
    release();

    expect(await sending).toBe(true);
    expect(await edited).toBeNull();
    expect(await removed).toBe(false);
    for (const one_ of [left, right, left, right]) await one_.store.flushWrites();
    expect([...left.sent, ...right.sent]).toEqual(["body a"]);
    expect(right.store.read(ada).items).toEqual([]);
    expect(JSON.parse(shared.tab().raw()!).records).toEqual([]);
  });

  it("Edit and Remove that win take the message out, from every tab", async () => {
    const shared = browser();
    const left = tab(shared.tab(), "s-1");
    const right = tab(shared.tab(), "s-2");
    await Promise.all([left.store.load(), right.store.load()]);
    const stopped = (id: string) => ({ ...one(id).items[0]!, held: "stopped" as const });
    left.store.write(ada, { ...KIN_WAITING_EMPTY, items: [stopped("a"), stopped("b")] });
    await left.store.flushWrites();
    await right.store.flushWrites();
    expect(await right.watcher.take(ada, "a")).toBe("body a");
    expect(await right.watcher.remove(ada, "b")).toBe(true);
    for (const one_ of [left, right, left]) await one_.store.flushWrites();
    expect(left.store.read(ada).items).toEqual([]);
    expect(JSON.parse(shared.tab().raw()!).records).toEqual([]);
    expect([...left.sent, ...right.sent]).toEqual([]);
  });

  it("another open tab's waiting message reads as waiting there, untouchable, until that tab goes", async () => {
    const shared = browser();
    const left = tab(shared.tab(), "s-1");
    const right = tab(shared.tab(), "s-2");
    await Promise.all([left.store.load(), right.store.load()]);
    left.store.write(ada, one("a"));
    await left.store.flushWrites();
    await right.store.flushWrites();

    const rows = () => kinWaitingRows(right.store.read(ada).items, "s-2");
    expect(rows().map((row) => [row.status, row.elsewhere])).toEqual([
      ["Waiting in another window", true],
    ]);
    expect(registryCount(right, ada)).toBe("1 waiting");
    // Its owner sends it, not this tab: Send now, Edit and Remove do nothing here.
    expect(await right.watcher.sendNow(ada, "a")).toBe(false);
    expect(await right.watcher.take(ada, "a")).toBeNull();
    expect(right.sent).toEqual([]);

    // The owning tab closes: what waited there is held here, for a tap.
    shared.close("s-1");
    await right.store.flushWrites();
    await right.store.flushWrites();
    expect(rows().map((row) => [row.status, row.elsewhere])).toEqual([["App was closed", false]]);
    expect(registryCount(right, ada)).toBe("1 held");
  });

  it("a tab claimed and then gone mid-send: its message comes back, held, rather than vanish", async () => {
    const shared = browser();
    const left = tab(shared.tab(), "s-1");
    const right = tab(shared.tab(), "s-2");
    await Promise.all([left.store.load(), right.store.load()]);
    left.store.write(ada, one("a"));
    await left.store.flushWrites();
    expect(await left.store.claim(ada, "a")).toBe("won");
    await right.store.flushWrites();
    expect(right.store.read(ada).items).toEqual([]);
    shared.close("s-1");
    await right.store.flushWrites();
    await right.store.flushWrites();
    expect(right.store.read(ada).items.map((item) => item.held)).toEqual(["sendUnknown"]);
  });

  it("without Web Locks, another tab's new waiting message isn't shown until a reload holds it", async () => {
    const shared = browser(false);
    const left = tab(shared.tab(), "s-1");
    const right = tab(shared.tab(), "s-2");
    await Promise.all([left.store.load(), right.store.load()]);
    left.store.write(ada, one("a"));
    await left.store.flushWrites();
    await right.store.flushWrites();
    expect(right.store.read(ada).items).toEqual([]);
    const reloaded = tab(shared.tab(), "s-3");
    await reloaded.store.load();
    expect(kinWaitingRows(reloaded.store.read(ada).items, "s-3")[0]!.status).toBe("App was closed");
  });

  it("Leave forgets this person's messages for the host before it is done, and sends none", async () => {
    const storage = memory();
    const side = tab(storage as never, "s-1");
    await side.store.load();
    const view = kinWaitingChatView({
      session: "s-1",
      live: true,
      agentId: "agent-finn",
      presence: [working],
      messages: [],
      now: 20_000,
    });
    const message = { id: "a", body: "first", createdAt: T(12) };
    await side.store.add(ada, message.id, (current) => kinWaitingAdd(current, view, message));
    side.store.write(other, one("c"));
    await side.store.flushWrites();

    await side.watcher.leave("env-1", "p-ada", async () => {
      // The run lands while the browser signs out: nothing goes on the way out.
      side.watcher.show(ada, { chat: direct, live: true, presence: [], messages: [reply] });
    });
    expect(side.store.read(ada).items).toEqual([]);
    expect(JSON.parse(storage.raw()!).records.map((record: { id: string }) => record.id)).toEqual([
      "c",
    ]);
    await side.store.flushWrites();
    expect(side.sent).toEqual([]);
  });

  it("a Leave whose sign-out fails forgets nothing", async () => {
    const storage = memory();
    const side = tab(storage as never, "s-1");
    await side.store.load();
    side.store.write(ada, one("a"));
    await side.store.flushWrites();
    await expect(
      side.watcher.leave("env-1", "p-ada", async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
    expect(side.store.read(ada).items.map((item) => item.id)).toEqual(["a"]);
    expect(JSON.parse(storage.raw()!).records).toHaveLength(1);
  });
});

describe("one action at a time on a waiting message, in one window", () => {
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
  const thinking = kinWaitingChatView({
    session: "s-1",
    live: true,
    agentId: "agent-finn",
    presence: [working],
    messages: [],
    now: 20_000,
  });

  const side = (
    storage: Parameters<typeof createKinWaiting>[0]["storage"],
    session: string,
    answer: (body: string) => "queued" | "full" = () => "queued",
  ) => {
    const registry = AtomRegistry.make();
    const store = createKinWaiting({ registry, storage, session, makeId: () => "id" });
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
        const result = answer(body);
        if (result === "queued") sent.push(body);
        return result;
      },
    });
    return { store, watcher, sent };
  };
  const held = (id: string) => ({ ...one(id).items[0]!, held: "stopped" as const });
  const stored = (storage: { readonly raw: () => string | null }) =>
    JSON.parse(storage.raw()!).records as Array<Record<string, unknown>>;

  it("a row either sends or becomes a draft, never both, while the first action is pending", async () => {
    for (const [first, second] of [
      ["edit", "send"],
      ["remove", "send"],
      ["send", "send"],
      ["send", "edit"],
    ] as const) {
      const shared = browser();
      const storage = shared.tab();
      const { store, watcher, sent } = side(storage, "s-1");
      await store.load();
      store.write(ada, { ...KIN_WAITING_EMPTY, items: [held("a")] });
      await store.flushWrites();

      const act = (action: "edit" | "remove" | "send") =>
        action === "edit"
          ? watcher.take(ada, "a")
          : action === "remove"
            ? watcher.remove(ada, "a")
            : watcher.sendNow(ada, "a");
      // Storage is busy (a slow disk, another tab mid-write): both taps land while it is.
      const release = shared.hold();
      const results = [act(first), act(second)];
      release();
      const [won, lost] = await Promise.all(results);
      await store.flushWrites();

      const label = `${first} then ${second}`;
      expect(won, label).toBe(first === "edit" ? "body a" : true);
      expect(lost, label).toBe(second === "edit" ? null : false);
      expect(sent, label).toEqual(first === "send" ? ["body a"] : []);
      expect(store.read(ada).items, label).toEqual([]);
      expect(stored(storage), label).toEqual([]);
    }
  });

  it("a refused send whose settle couldn't be saved stays in sight, held, through another tab's write", async () => {
    const shared = browser();
    const inner = shared.tab();
    const control = { failing: false, refusing: true };
    const leftStorage = {
      ...inner,
      save: async (payload: string) => {
        if (control.failing) throw new Error("QuotaExceededError");
        await inner.save(payload);
      },
    };
    const left = side(leftStorage, "s-1", () => {
      if (!control.refusing) return "queued";
      // The outbox refuses it, and then storage refuses to record that.
      control.failing = true;
      return "full";
    });
    const right = side(shared.tab(), "s-2");
    await Promise.all([left.store.load(), right.store.load()]);
    left.store.write(ada, { ...KIN_WAITING_EMPTY, items: [held("a"), held("b")] });
    await left.store.flushWrites();
    await right.store.flushWrites();

    expect(await left.watcher.sendNow(ada, "a")).toBe(false);
    control.failing = false;
    const rows = () =>
      kinWaitingRows(left.store.read(ada).items, "s-1").map((row) => [row.id, row.status]);
    expect(rows()).toEqual([
      ["a", "Not sent"],
      ["b", "Stopped"],
    ]);

    // Another tab removes the other one: this tab's refused message stays, still held.
    expect(await right.watcher.remove(ada, "b")).toBe(true);
    await right.store.flushWrites();
    await left.store.flushWrites();
    expect(rows()).toEqual([["a", "Not sent"]]);
    // Still this tab's while it is open: the other tab follows the stored record.
    expect(right.store.read(ada).items).toEqual([]);

    // This tab's next save writes the settle that was refused: no claim is left behind.
    left.store.write(other, one("c"));
    await left.store.flushWrites();
    expect(
      stored(inner).map(({ id, held: reason, claimedBy }) => [id, reason, claimedBy ?? null]),
    ).toEqual([
      ["a", "sendFailed", null],
      ["c", null, null],
    ]);
    // Send now on it is a fresh tap: it goes, once.
    control.refusing = false;
    expect(await left.watcher.sendNow(ada, "a")).toBe(true);
    await left.store.flushWrites();
    expect(left.sent).toEqual(["body a"]);
    expect(stored(inner).map(({ id }) => id)).toEqual(["c"]);
  });

  it("a wait saved after the reply landed is judged at once: it goes, without a navigation", async () => {
    const shared = browser();
    const storage = shared.tab();
    const { store, watcher, sent } = side(storage, "s-1");
    await store.load();
    watcher.show(ada, { chat: direct, live: true, presence: [working], messages: [] });
    const message = { id: "a", body: "first", createdAt: T(12) };

    // The save is slow; the reply lands on screen before it is done.
    const release = shared.hold();
    const added = store.add(ada, message.id, (current) =>
      kinWaitingAdd(current, thinking, message),
    );
    watcher.show(ada, { chat: direct, live: true, presence: [], messages: [reply] });
    release();
    expect(await added).toBe("added");
    await store.flushWrites();
    expect(sent).toEqual(["first"]);
    expect(store.read(ada).items).toEqual([]);
  });

  it("a wait placed from a screen a step behind is judged against what this window has seen", async () => {
    const storage = memory();
    const { store, watcher, sent } = side(storage, "s-1");
    await store.load();
    // The reply is already in this window; the composer's view of the run is a render behind.
    watcher.show(ada, { chat: direct, live: true, presence: [], messages: [reply] });
    await store.flushWrites();
    const message = { id: "a", body: "first", createdAt: T(14) };
    expect(
      await watcher.add(ada, message.id, (current) => kinWaitingAdd(current, thinking, message)),
    ).toBe("added");
    await store.flushWrites();
    expect(sent).toEqual(["first"]);
    expect(store.read(ada).items).toEqual([]);
  });
});

describe("the phone leaves and comes back: time away decides", () => {
  const T = (second: number) => `2026-12-01T09:00:${String(second).padStart(2, "0")}.000Z`;
  const working = (label: string | null = null) =>
    ({
      agentId: "agent-finn",
      wakeupId: "w-1",
      state: "working",
      label,
      startedAt: T(10),
      since: T(10),
    }) as KinPresence;
  const reply = {
    messageId: "m-15",
    status: "posted",
    author: { _tag: "agent", agentId: "agent-finn" },
    createdAt: T(15),
  } as unknown as KinMessage;
  const direct = { kind: "direct", agentId: "agent-finn" } as const;

  /** One message waiting behind w-1; `clock.ms` is this device's clock, moved by the test. */
  const phone = async () => {
    const shared = browser();
    const registry = AtomRegistry.make();
    const store = createKinWaiting({
      registry,
      storage: shared.tab(),
      session: "s-1",
      makeId: () => "id",
    });
    const sent: Array<string> = [];
    const clock = { ms: 20_000 };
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
      now: () => clock.ms,
    });
    await store.load();
    watcher.show(ada, { chat: direct, live: true, presence: [working()], messages: [] });
    const view = kinWaitingChatView({
      session: "s-1",
      live: true,
      agentId: "agent-finn",
      presence: [working()],
      messages: [],
      now: clock.ms,
    });
    const message = { id: "a", body: "first", createdAt: T(12) };
    expect(await watcher.add(ada, "a", (current) => kinWaitingAdd(current, view, message))).toBe(
      "added",
    );
    await store.flushWrites();
    const landed = () =>
      watcher.show(ada, { chat: direct, live: true, presence: [], messages: [reply] });
    const held = () => store.read(ada).items.map((item) => [item.id, item.held]);
    return { shared, store, watcher, sent, clock, landed, held };
  };

  it("away 30 s or more: on return it is held at once, though the reply only shows after", async () => {
    const { store, watcher, sent, clock, landed, held } = await phone();
    // Home: inactive, then background, as the simulator reports them.
    watcher.pause();
    clock.ms += 5_000;
    watcher.pause();
    clock.ms += 55_000;
    // Active first; the socket's buffered frames, with the reply, come after.
    watcher.resume();
    await store.flushWrites();
    expect(held()).toEqual([["a", "away"]]);
    landed();
    await store.flushWrites();
    expect(sent).toEqual([]);
    expect(held()).toEqual([["a", "away"]]);
    // Only the person's tap sends it.
    expect(await watcher.sendNow(ada, "a")).toBe(true);
    expect(sent).toEqual(["first"]);
  });

  it("back to active with no leaving moment recorded: held", async () => {
    const { store, watcher, sent, landed, held } = await phone();
    watcher.resume();
    await store.flushWrites();
    landed();
    await store.flushWrites();
    expect(sent).toEqual([]);
    expect(held()).toEqual([["a", "away"]]);
  });

  it("away under 30 s while the reply landed: as if it had stayed, the first goes on return", async () => {
    const { store, watcher, sent, clock, landed, held } = await phone();
    watcher.pause();
    landed();
    await store.flushWrites();
    // Nothing sends while it is not in front.
    expect(sent).toEqual([]);
    clock.ms += 10_000;
    watcher.resume();
    await store.flushWrites();
    expect(sent).toEqual(["first"]);
    expect(held()).toEqual([]);
  });

  it("away under 30 s while the reply goes on: it waits, and goes once at the end", async () => {
    const { store, watcher, sent, clock, landed, held } = await phone();
    watcher.pause();
    clock.ms += 10_000;
    watcher.resume();
    watcher.show(ada, { chat: direct, live: true, presence: [working("Writing")], messages: [] });
    await store.flushWrites();
    expect(held()).toEqual([["a", null]]);
    landed();
    await store.flushWrites();
    expect(sent).toEqual(["first"]);
  });

  it("a send already on its way when the app leaves for 30 s or more does not go: held", async () => {
    const { shared, store, watcher, sent, clock, landed, held } = await phone();
    const release = shared.hold();
    landed();
    // The claim to send it waits on storage; the app goes away meanwhile, and comes back late.
    await Promise.resolve();
    watcher.pause();
    clock.ms += 45_000;
    watcher.resume();
    release();
    await store.flushWrites();
    expect(sent).toEqual([]);
    expect(held()).toEqual([["a", "away"]]);
  });
});

describe("nothing crosses Leave", () => {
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

  /** One browser tab; `outbox` is every body handed to the ordinary send. */
  const signedIn = async () => {
    const shared = browser();
    const storage = shared.tab();
    const registry = AtomRegistry.make();
    const store = createKinWaiting({ registry, storage, session: "s-1", makeId: () => "id" });
    const outbox: Array<string> = [];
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
        outbox.push(body);
        return "queued";
      },
    });
    await store.load();
    const records = () => JSON.parse(storage.raw() ?? '{"records":[]}').records as Array<unknown>;
    return { shared, store, watcher, outbox, records };
  };

  const waiting = async (side: Awaited<ReturnType<typeof signedIn>>) => {
    side.watcher.show(ada, { chat: direct, live: true, presence: [working], messages: [] });
    const view = kinWaitingChatView({
      session: "s-1",
      live: true,
      agentId: "agent-finn",
      presence: [working],
      messages: [],
      now: 20_000,
    });
    const message = { id: "a", body: "first", createdAt: T(12) };
    await side.watcher.add(ada, "a", (current) => kinWaitingAdd(current, view, message));
    await side.store.flushWrites();
  };

  it("an automatic send waiting for its claim when Leave is confirmed never reaches the outbox", async () => {
    const side = await signedIn();
    await waiting(side);
    const release = side.shared.hold();
    // The reply lands: the send is decided and waits on storage for its claim.
    side.watcher.show(ada, { chat: direct, live: true, presence: [], messages: [reply] });
    await Promise.resolve();
    const left = side.watcher.leave("env-1", "p-ada", async () => {});
    release();
    await left;
    await side.store.flushWrites();
    expect(side.outbox).toEqual([]);
    expect(side.store.read(ada).items).toEqual([]);
    expect(side.records()).toEqual([]);
  });

  it("a Send now waiting for its claim when Leave is confirmed never reaches the outbox", async () => {
    const side = await signedIn();
    side.store.write(ada, { ...one("a"), items: [{ ...one("a").items[0]!, held: "stopped" }] });
    await side.store.flushWrites();
    const release = side.shared.hold();
    const tapped = side.watcher.sendNow(ada, "a");
    // Sign-out is slow too: the claim settles while it is under way.
    let signedOut = () => {};
    const left = side.watcher.leave(
      "env-1",
      "p-ada",
      () => new Promise<void>((resolve) => (signedOut = resolve)),
    );
    release();
    expect(await tapped).toBe(false);
    signedOut();
    await left;
    await side.store.flushWrites();
    expect(side.outbox).toEqual([]);
    expect(side.store.read(ada).items).toEqual([]);
    expect(side.records()).toEqual([]);
  });

  it("a Leave whose sign-out fails keeps that Send now's message, held, and sends nothing", async () => {
    const side = await signedIn();
    side.store.write(ada, { ...one("a"), items: [{ ...one("a").items[0]!, held: "stopped" }] });
    await side.store.flushWrites();
    const release = side.shared.hold();
    const tapped = side.watcher.sendNow(ada, "a");
    let refuse = (_error: Error) => {};
    const left = side.watcher.leave(
      "env-1",
      "p-ada",
      () => new Promise<void>((_resolve, reject) => (refuse = reject)),
    );
    release();
    expect(await tapped).toBe(false);
    refuse(new Error("offline"));
    await expect(left).rejects.toThrow("offline");
    await side.store.flushWrites();
    expect(side.outbox).toEqual([]);
    expect(side.store.read(ada).items.map((item) => [item.id, item.held])).toEqual([["a", "away"]]);
    expect(side.records()).toHaveLength(1);
  });

  it("the phone removes the host while a send waits for its claim: it never reaches the outbox", async () => {
    const side = await signedIn();
    await waiting(side);
    const release = side.shared.hold();
    side.watcher.show(ada, { chat: direct, live: true, presence: [], messages: [reply] });
    await Promise.resolve();
    const cleared = side.store.clearEnvironment("env-1");
    release();
    await cleared;
    await side.store.flushWrites();
    expect(side.outbox).toEqual([]);
    expect(side.records()).toEqual([]);
  });
});
