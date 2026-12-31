import { describe, expect, it } from "vite-plus/test";

import { FakeT3Bridge, type BridgeSendTurnInput } from "../src/bridge.ts";
import { SocietyError } from "../src/core/errors.ts";
import { SocietyEventBus } from "../src/core/events.ts";
import { DEFAULT_BREAKER_CONFIG, SocietyMailbox } from "../src/core/mailbox.ts";
import { RoleModelsManager } from "../src/core/models.ts";
import type { NotificationManager } from "../src/core/notifications.ts";
import { SocietyRegistry } from "../src/core/registry.ts";
import { openMemoryStore, type SocietyStore } from "../src/core/store.ts";
import { WatchManager } from "../src/core/watches.ts";
import { parseMessages } from "../src/protocol/index.ts";
import type { SocietyAgent } from "../src/protocol/index.ts";

const EPOCH = Date.parse("2026-01-01T00:00:00.000Z");

interface RaisedAttention {
  readonly agentId: string;
  readonly threadId: string;
  readonly kind: string;
  readonly headline: string;
  readonly turnId?: string;
}

class FakeNotifications {
  readonly raised: RaisedAttention[] = [];

  raiseSystemAttention(input: RaisedAttention): void {
    this.raised.push(input);
  }
}

interface Clock {
  now: number;
  advance(ms: number): void;
}

interface Harness {
  readonly store: SocietyStore;
  readonly events: SocietyEventBus;
  readonly bridge: FakeT3Bridge;
  readonly registry: SocietyRegistry;
  readonly notifications: FakeNotifications;
  readonly mailbox: SocietyMailbox;
  readonly watches: WatchManager;
  readonly clock: Clock;
  readonly log: Array<{ type: string; payload: unknown }>;
  close(): void;
}

async function setup(): Promise<Harness> {
  const store = openMemoryStore();
  const events = new SocietyEventBus();
  const clock: Clock = {
    now: EPOCH,
    advance(ms) {
      this.now += ms;
    },
  };
  const bridge = new FakeT3Bridge({ now: () => new Date(clock.now).toISOString() });
  const models = new RoleModelsManager(store, bridge, events);
  const registry = new SocietyRegistry(store, bridge, events, models);
  const notifications = new FakeNotifications();
  const mailbox = new SocietyMailbox(
    store,
    bridge,
    events,
    registry,
    notifications as unknown as NotificationManager,
    () => clock.now,
  );
  const watches = new WatchManager(store, events, registry, mailbox, () => clock.now);
  const log: Array<{ type: string; payload: unknown }> = [];
  events.subscribe((event) => log.push({ type: event.type, payload: event.payload }));
  return {
    store,
    events,
    bridge,
    registry,
    notifications,
    mailbox,
    watches,
    clock,
    log,
    close: () => store.close(),
  };
}

async function seedAgents(h: Harness): Promise<{ master: SocietyAgent; spec: SocietyAgent }> {
  const master = await h.registry.ensureMaster();
  const spec = await h.registry.spawn(master.id, {
    title: "Tests",
    brief: "Run the test suite.",
    project: null,
    notify: true,
    sendBrief: false,
  });
  return { master, spec };
}

function mustTurn(h: Harness, index: number): BridgeSendTurnInput {
  const turn = h.bridge.sentTurns[index];
  if (!turn) throw new Error(`No sent turn at index ${index}`);
  return turn;
}

async function rejectionOf(promise: Promise<unknown>): Promise<SocietyError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SocietyError) return error;
    throw error;
  }
  throw new Error("Expected the promise to reject with a SocietyError");
}

function syncError(fn: () => unknown): SocietyError {
  try {
    fn();
  } catch (error) {
    if (error instanceof SocietyError) return error;
    throw error;
  }
  throw new Error("Expected the call to throw a SocietyError");
}

describe("SocietyMailbox", () => {
  it("delivers an agent-to-agent message as a <base-layer-messages> envelope", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      const before = h.log.length;

      const sent = await h.mailbox.send(master.id, {
        to: spec.address,
        body: "Does the current controller expose torque feedback?",
      });

      expect(sent.from).toBe("master");
      expect(sent.to).toBe(spec.address);
      expect(sent.state).toBe("delivered");
      expect(sent.delivery).toBe("steer");
      expect(sent.reply_to).toBeNull();
      expect(sent.delivered_at).toBe("2026-01-01T00:00:00.000Z");
      expect(h.mailbox.get(sent.id)).toEqual(sent);
      expect(h.mailbox.require(sent.id)).toEqual(sent);
      expect(syncError(() => h.mailbox.require("msg_missing")).code).toBe("not_found");

      expect(h.bridge.sentTurns).toHaveLength(1);
      const turn = mustTurn(h, 0);
      expect(turn.threadId).toBe(spec.t3_thread_id);
      expect(turn.delivery).toBe("steer");
      expect(turn.senderThreadId).toBe(master.t3_thread_id);
      expect(turn.text).toContain("<base-layer-messages>");
      expect(parseMessages(turn.text)).toEqual([
        {
          id: sent.id,
          from: "master",
          sent: sent.created_at,
          body: "Does the current controller expose torque feedback?",
          reply_to: null,
        },
      ]);

      expect(h.log.slice(before).map((event) => event.type)).toEqual([
        "message.created",
        "message.updated",
        "message.updated",
      ]);
      expect(h.log.slice(before)[2]?.payload).toEqual(sent);
    } finally {
      h.close();
    }
  });

  it("resolves recipients by id or address and carries reply_to and queue delivery", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      const first = await h.mailbox.send(master.id, { to: spec.id, body: "Ping" });
      expect(first.to).toBe(spec.address);
      expect(mustTurn(h, 0).threadId).toBe(spec.t3_thread_id);

      const reply = await h.mailbox.send(spec.id, {
        to: master.address,
        body: "Pong",
        reply_to: first.id,
        delivery: "queue",
      });
      expect(reply.reply_to).toBe(first.id);
      expect(reply.delivery).toBe("queue");
      const turn = mustTurn(h, 1);
      expect(turn.threadId).toBe(master.t3_thread_id);
      expect(turn.delivery).toBe("queue");
      expect(turn.senderThreadId).toBe(spec.t3_thread_id);
      expect(parseMessages(turn.text)[0]).toMatchObject({
        id: reply.id,
        from: spec.address,
        reply_to: first.id,
        body: "Pong",
      });

      const badReply = await rejectionOf(
        h.mailbox.send(master.id, { to: spec.address, body: "x", reply_to: "msg_missing" }),
      );
      expect(badReply.code).toBe("invalid_request");
      expect(badReply.message).toContain("msg_missing");
      expect(h.bridge.sentTurns).toHaveLength(2);
    } finally {
      h.close();
    }
  });

  it("rejects human and system recipients with actionable errors", async () => {
    const h = await setup();
    try {
      const { master } = await seedAgents(h);

      const human = await rejectionOf(h.mailbox.send(master.id, { to: "human", body: "hi" }));
      expect(human.code).toBe("invalid_request");
      expect(human.message).toContain("agent-to-agent only");
      expect(human.message).toContain("notify_human");
      expect(human.message).toContain("normal chat reply");

      const padded = await rejectionOf(h.mailbox.send(master.id, { to: " Human ", body: "hi" }));
      expect(padded.code).toBe("invalid_request");

      const system = await rejectionOf(h.mailbox.send(master.id, { to: "system", body: "hi" }));
      expect(system.code).toBe("invalid_request");
      expect(system.message).toContain("does not receive messages");

      expect(h.mailbox.listMessages()).toHaveLength(0);
      expect(h.bridge.sentTurns).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it("rejects empty bodies, unknown recipients and settled recipients", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      const other = await h.registry.spawn(master.id, {
        title: "Other",
        brief: "Work.",
        project: null,
        notify: false,
        sendBrief: false,
      });
      await h.registry.settle(other.id);

      const empty = await rejectionOf(
        h.mailbox.send(master.id, { to: spec.address, body: "   \n" }),
      );
      expect(empty.code).toBe("invalid_request");

      const missing = await rejectionOf(
        h.mailbox.send(master.id, { to: "master/nobody", body: "hi" }),
      );
      expect(missing.code).toBe("not_found");

      const settled = await rejectionOf(
        h.mailbox.send(master.id, { to: other.address, body: "hi" }),
      );
      expect(settled.code).toBe("conflict");
      expect(settled.message).toContain("settled");

      expect(h.mailbox.listMessages()).toHaveLength(0);
      expect(h.bridge.sentTurns).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it("holds messages past the runaway threshold and releases or cancels them", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      expect(DEFAULT_BREAKER_CONFIG).toEqual({ mode: "hold", maxMessages: 20, windowMs: 300_000 });
      expect(h.mailbox.getBreakerConfig()).toEqual(DEFAULT_BREAKER_CONFIG);

      const configured = h.mailbox.setBreakerConfig({ maxMessages: 3, windowMs: 60_000 });
      expect(configured).toEqual({ mode: "hold", maxMessages: 3, windowMs: 60_000 });
      expect(h.mailbox.getBreakerConfig()).toEqual(configured);
      expect(h.store.getKvJson("breaker_config")).toEqual(configured);

      for (const body of ["one", "two", "three"]) {
        const delivered = await h.mailbox.send(master.id, { to: spec.address, body });
        expect(delivered.state).toBe("delivered");
      }
      expect(h.bridge.sentTurns).toHaveLength(3);
      expect(h.notifications.raised).toHaveLength(0);

      const held = await h.mailbox.send(master.id, { to: spec.address, body: "four" });
      expect(held.state).toBe("held");
      expect(h.bridge.sentTurns).toHaveLength(3);
      expect(h.notifications.raised).toHaveLength(1);
      expect(h.notifications.raised[0]).toMatchObject({
        agentId: master.id,
        threadId: master.t3_thread_id,
        kind: "breaker",
      });
      const headline = h.notifications.raised[0]?.headline ?? "";
      expect(headline).toContain("Runaway breaker");
      expect(headline).toContain(master.address);
      expect(headline).toContain(spec.address);
      expect(headline).toContain(held.id);

      // The pair counts in either direction, and a second trip in the same window is silent.
      const heldBack = await h.mailbox.send(spec.id, { to: master.address, body: "five" });
      expect(heldBack.state).toBe("held");
      expect(h.notifications.raised).toHaveLength(1);
      expect(h.mailbox.listHeld().map((m) => m.id)).toEqual([held.id, heldBack.id]);

      const released = await h.mailbox.releaseHeld(held.id);
      expect(released.state).toBe("delivered");
      expect(h.bridge.sentTurns).toHaveLength(4);
      expect(mustTurn(h, 3).threadId).toBe(spec.t3_thread_id);

      const cancelled = h.mailbox.cancelHeld(heldBack.id);
      expect(cancelled.state).toBe("cancelled");
      expect(h.mailbox.listHeld()).toHaveLength(0);

      const notHeld = await rejectionOf(h.mailbox.releaseHeld(heldBack.id));
      expect(notHeld.code).toBe("conflict");
      expect(syncError(() => h.mailbox.cancelHeld(held.id)).code).toBe("conflict");
    } finally {
      h.close();
    }
  });

  it("reports a tripped breaker once per window and again after the window passes", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      h.mailbox.setBreakerConfig({ maxMessages: 2, windowMs: 1_000 });

      await h.mailbox.send(master.id, { to: spec.address, body: "1" });
      await h.mailbox.send(master.id, { to: spec.address, body: "2" });
      expect(h.notifications.raised).toHaveLength(0);

      const third = await h.mailbox.send(master.id, { to: spec.address, body: "3" });
      expect(third.state).toBe("held");
      expect(h.notifications.raised).toHaveLength(1);

      h.clock.advance(500);
      const fourth = await h.mailbox.send(master.id, { to: spec.address, body: "4" });
      expect(fourth.state).toBe("held");
      expect(h.notifications.raised).toHaveLength(1);

      h.clock.advance(600);
      const fifth = await h.mailbox.send(master.id, { to: spec.address, body: "5" });
      expect(fifth.state).toBe("delivered");
      const sixth = await h.mailbox.send(master.id, { to: spec.address, body: "6" });
      expect(sixth.state).toBe("held");
      expect(h.notifications.raised).toHaveLength(2);
    } finally {
      h.close();
    }
  });

  it("alerts without holding in notify mode and does nothing in off mode", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      h.mailbox.setBreakerConfig({ mode: "notify", maxMessages: 2, windowMs: 60_000 });

      await h.mailbox.send(master.id, { to: spec.address, body: "1" });
      await h.mailbox.send(master.id, { to: spec.address, body: "2" });
      const third = await h.mailbox.send(master.id, { to: spec.address, body: "3" });
      expect(third.state).toBe("delivered");
      expect(h.notifications.raised).toHaveLength(1);
      expect(h.notifications.raised[0]?.headline).toContain("notify only");
      expect(h.mailbox.listHeld()).toHaveLength(0);

      h.mailbox.setBreakerConfig({ mode: "off" });
      for (let i = 0; i < 4; i++) {
        const sent = await h.mailbox.send(master.id, { to: spec.address, body: `off ${i}` });
        expect(sent.state).toBe("delivered");
      }
      expect(h.notifications.raised).toHaveLength(1);
      expect(h.mailbox.listHeld()).toHaveLength(0);
      expect(h.bridge.sentTurns).toHaveLength(7);
    } finally {
      h.close();
    }
  });

  it("marks a failed delivery and tells the sender from system", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      const realSendTurn = h.bridge.sendTurn.bind(h.bridge);
      h.bridge.sendTurn = async (input) => {
        if (input.threadId === spec.t3_thread_id) throw new Error("thread is gone");
        await realSendTurn(input);
      };

      const failed = await h.mailbox.send(master.id, { to: spec.address, body: "Ping" });
      expect(failed.state).toBe("failed");
      expect(failed.delivered_at).toBeNull();

      expect(h.bridge.sentTurns).toHaveLength(1);
      const noticeTurn = mustTurn(h, 0);
      expect(noticeTurn.threadId).toBe(master.t3_thread_id);
      const notice = parseMessages(noticeTurn.text)[0];
      expect(notice).toMatchObject({ from: "system", reply_to: failed.id });
      expect(notice?.body).toContain(failed.id);
      expect(notice?.body).toContain("could not be delivered");
      expect(notice?.body).toContain("thread is gone");

      const systemMessages = h.mailbox
        .listMessages({ agentId: master.id })
        .filter((m) => m.from === "system");
      expect(systemMessages).toHaveLength(1);
      expect(systemMessages[0]?.state).toBe("delivered");
      expect(systemMessages[0]?.reply_to).toBe(failed.id);
    } finally {
      h.close();
    }
  });

  it("never recurses when the failure notice itself fails", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      h.bridge.sendTurn = async () => {
        throw new Error("everything is down");
      };

      const failed = await h.mailbox.send(master.id, { to: spec.address, body: "Ping" });
      expect(failed.state).toBe("failed");

      const systemMessages = h.mailbox
        .listMessages({ agentId: master.id })
        .filter((m) => m.from === "system");
      expect(systemMessages).toHaveLength(1);
      expect(systemMessages[0]?.state).toBe("failed");
      expect(systemMessages[0]?.body).toContain("everything is down");
    } finally {
      h.close();
    }
  });

  it("sendSystem delivers from system and bypasses the breaker", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      h.mailbox.setBreakerConfig({ maxMessages: 1, windowMs: 60_000 });
      await h.mailbox.send(master.id, { to: spec.address, body: "1" });
      const held = await h.mailbox.send(master.id, { to: spec.address, body: "2" });
      expect(held.state).toBe("held");
      expect(h.mailbox.listHeld()).toHaveLength(1);

      const system = await h.mailbox.sendSystem(spec.id, "Heads up");
      expect(system.from).toBe("system");
      expect(system.to).toBe(spec.address);
      expect(system.state).toBe("delivered");
      expect(h.mailbox.listHeld()).toHaveLength(1);

      const turn = mustTurn(h, 1);
      expect(turn.threadId).toBe(spec.t3_thread_id);
      expect(turn.senderThreadId).toBeUndefined();
      expect(parseMessages(turn.text)[0]).toMatchObject({ from: "system", body: "Heads up" });
    } finally {
      h.close();
    }
  });

  it("sendSystem persists failed messages for missing or settled recipients without throwing", async () => {
    const h = await setup();
    try {
      const { master } = await seedAgents(h);
      const other = await h.registry.spawn(master.id, {
        title: "Other",
        brief: "Work.",
        project: null,
        notify: false,
        sendBrief: false,
      });
      await h.registry.settle(other.id);

      const missing = await h.mailbox.sendSystem("master/nobody", "Anyone there?");
      expect(missing.state).toBe("failed");
      expect(missing.from).toBe("system");
      expect(missing.to).toBe("master/nobody");

      const settled = await h.mailbox.sendSystem(other.id, "Are you there?");
      expect(settled.state).toBe("failed");
      expect(settled.to).toBe(other.address);
      expect(h.bridge.sentTurns).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it("lists messages by agent, state and limit", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      const a = await h.mailbox.send(master.id, { to: spec.address, body: "a" });
      const b = await h.mailbox.send(spec.id, { to: master.address, body: "b" });
      await h.mailbox.sendSystem(spec.id, "c");

      expect(h.mailbox.listMessages()).toHaveLength(3);
      expect(h.mailbox.listMessages({ state: "delivered" })).toHaveLength(3);
      expect(h.mailbox.listMessages({ state: "held" })).toHaveLength(0);
      expect(
        h.mailbox
          .listMessages({ agentId: master.id })
          .map((m) => m.id)
          .sort(),
      ).toEqual([a.id, b.id].sort());
      expect(h.mailbox.listMessages({ limit: 1 })).toHaveLength(1);
      expect(h.mailbox.listMessages({ agentId: spec.address, state: "delivered" })).toHaveLength(3);
    } finally {
      h.close();
    }
  });
});

describe("WatchManager", () => {
  it("creates one unfired watch per target and dedupes a repeated watch", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      const watcher = await h.registry.spawn(master.id, {
        title: "Watcher",
        brief: "Watch.",
        project: null,
        notify: false,
        sendBrief: false,
      });
      const before = h.log.length;

      const [first] = h.watches.watch(watcher.id, [spec.address]);
      expect(first?.watcher_id).toBe(watcher.id);
      expect(first?.target_id).toBe(spec.id);
      expect(first?.fired_at).toBeNull();
      expect(h.log.slice(before).filter((e) => e.type === "watch.created")).toHaveLength(1);

      const [again] = h.watches.watch(watcher.id, [spec.id]);
      expect(again?.id).toBe(first?.id);
      expect(h.log.slice(before).filter((e) => e.type === "watch.created")).toHaveLength(1);
      expect(h.watches.listActive()).toHaveLength(1);
      expect(h.watches.listActive(watcher.id)).toHaveLength(1);
      expect(h.watches.listActive(master.id)).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it("rejects watching yourself, a settled agent or an unknown agent", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      const settled = await h.registry.spawn(master.id, {
        title: "Settled",
        brief: "Done.",
        project: null,
        notify: false,
        sendBrief: false,
      });
      await h.registry.settle(settled.id);

      expect(syncError(() => h.watches.watch(spec.id, [spec.address])).code).toBe(
        "invalid_request",
      );
      expect(syncError(() => h.watches.watch(master.id, [settled.address])).code).toBe("conflict");
      expect(syncError(() => h.watches.watch(master.id, ["master/nobody"])).code).toBe("not_found");
      expect(h.watches.listActive()).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  it("fires a watch once on idle with the address, capped snippet and read_agent hint", async () => {
    const h = await setup();
    try {
      const { master } = await seedAgents(h);
      const watcher = await h.registry.spawn(master.id, {
        title: "Watcher",
        brief: "Watch.",
        project: null,
        notify: false,
        sendBrief: false,
      });
      const target = await h.registry.spawn(master.id, {
        title: "Target",
        brief: "Work.",
        project: null,
        notify: false,
        sendBrief: false,
      });
      h.watches.watch(watcher.id, [target.id]);

      const result = await h.watches.onAgentIdle(target.id, `${"x".repeat(300)} tail`);
      expect(result).toEqual({ notifiedWatcherIds: [watcher.id], notifiedOwnerId: null });
      expect(h.watches.listActive()).toHaveLength(0);
      expect(h.bridge.sentTurns).toHaveLength(1);

      const turn = mustTurn(h, 0);
      expect(turn.threadId).toBe(watcher.t3_thread_id);
      const notice = parseMessages(turn.text)[0];
      expect(notice?.from).toBe("system");
      expect(notice?.body).toContain(target.address);
      expect(notice?.body).toContain("is idle");
      expect(notice?.body).toContain("read_agent");
      const snippet = (notice?.body.split("\n\n")[1] ?? "").trim();
      expect(snippet.length).toBeLessThanOrEqual(240);
      expect(snippet.endsWith("…")).toBe(true);
      expect(notice?.body).not.toContain("tail");

      const second = await h.watches.onAgentIdle(target.id, "nothing new");
      expect(second).toEqual({ notifiedWatcherIds: [], notifiedOwnerId: null });
      expect(h.bridge.sentTurns).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  it("notifies the owner once when the specialist first goes idle, then clears notify_owner", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      expect(spec.notify_owner).toBe(true);

      const first = await h.watches.onAgentIdle(spec.id, "All done");
      expect(first).toEqual({ notifiedWatcherIds: [], notifiedOwnerId: master.id });
      expect(h.bridge.sentTurns).toHaveLength(1);
      expect(mustTurn(h, 0).threadId).toBe(master.t3_thread_id);
      expect(h.registry.requireAgent(spec.id).notify_owner).toBe(false);

      const second = await h.watches.onAgentIdle(spec.id, "Still done");
      expect(second).toEqual({ notifiedWatcherIds: [], notifiedOwnerId: null });
      expect(h.bridge.sentTurns).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  it("does not tell the owner twice when the owner is also watching", async () => {
    const h = await setup();
    try {
      const { master, spec } = await seedAgents(h);
      const other = await h.registry.spawn(master.id, {
        title: "Other",
        brief: "Watch.",
        project: null,
        notify: false,
        sendBrief: false,
      });
      h.watches.watch(master.id, [spec.id]);
      h.watches.watch(other.id, [spec.id]);

      const result = await h.watches.onAgentIdle(spec.id, "Done");
      expect([...result.notifiedWatcherIds].sort()).toEqual([master.id, other.id].sort());
      expect(result.notifiedOwnerId).toBeNull();
      expect(h.bridge.sentTurns).toHaveLength(2);
      expect(h.registry.requireAgent(spec.id).notify_owner).toBe(false);
    } finally {
      h.close();
    }
  });

  it("skips a settled watcher but still spends its watch", async () => {
    const h = await setup();
    try {
      const { master } = await seedAgents(h);
      const watcher = await h.registry.spawn(master.id, {
        title: "Watcher",
        brief: "Watch.",
        project: null,
        notify: false,
        sendBrief: false,
      });
      const target = await h.registry.spawn(master.id, {
        title: "Target",
        brief: "Work.",
        project: null,
        notify: false,
        sendBrief: false,
      });
      h.watches.watch(watcher.id, [target.id]);
      await h.registry.settle(watcher.id);

      const result = await h.watches.onAgentIdle(target.id, "Done");
      expect(result).toEqual({ notifiedWatcherIds: [], notifiedOwnerId: null });
      expect(h.bridge.sentTurns).toHaveLength(0);
      expect(h.watches.listActive()).toHaveLength(0);
      const row = h.store.db
        .prepare("SELECT fired_at FROM society_watches WHERE watcher_id = ?")
        .get(watcher.id);
      expect(row?.fired_at).not.toBeNull();
    } finally {
      h.close();
    }
  });

  it("keeps watches and notify_owner unspent when delivery fails, and fires once a retry succeeds", async () => {
    const h = await setup();
    try {
      const { master } = await seedAgents(h);
      const watcher = await h.registry.spawn(master.id, {
        title: "Watcher",
        brief: "Watch.",
        project: null,
        notify: false,
        sendBrief: false,
      });
      const target = await h.registry.spawn(master.id, {
        title: "Target",
        brief: "Work.",
        project: null,
        notify: true,
        sendBrief: false,
      });
      h.watches.watch(watcher.id, [target.id]);

      const originalSendTurn = h.bridge.sendTurn.bind(h.bridge);
      h.bridge.sendTurn = async () => {
        throw new Error("mailbox down");
      };

      const failed = await h.watches.onAgentIdle(target.id, "Done");
      expect(failed).toEqual({ notifiedWatcherIds: [], notifiedOwnerId: null });
      expect(h.watches.listActive()).toHaveLength(1);
      expect(h.registry.requireAgent(target.id).notify_owner).toBe(true);

      h.bridge.sendTurn = originalSendTurn;
      const retried = await h.watches.onAgentIdle(target.id, "Done");
      expect(retried).toEqual({ notifiedWatcherIds: [watcher.id], notifiedOwnerId: master.id });
      expect(h.watches.listActive()).toHaveLength(0);
      expect(h.registry.requireAgent(target.id).notify_owner).toBe(false);
    } finally {
      h.close();
    }
  });

  it("returns quietly for an unknown agent id", async () => {
    const h = await setup();
    try {
      const result = await h.watches.onAgentIdle("agt_missing", "Done");
      expect(result).toEqual({ notifiedWatcherIds: [], notifiedOwnerId: null });
    } finally {
      h.close();
    }
  });
});
