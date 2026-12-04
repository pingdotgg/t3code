import type {
  LanGroupEventEnvelope,
  LanGroupId,
  LanGroupMemberId,
  LanGroupSnapshot,
  LanGroupStreamItem,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createBrowserLanGroupClient, isLanGroupMembershipError } from "./browserClient";

const GROUP = "g1" as LanGroupId;

const fakeTimers = (): Disposable => {
  vi.useFakeTimers();
  return { [Symbol.dispose]: () => vi.useRealTimers() };
};

const snapshot = (lastSeq: number): LanGroupSnapshot =>
  ({
    group: {
      id: GROUP,
      name: "group",
      ownerMemberId: "owner",
      createdAt: "2026-12-04T00:00:00.000Z",
      groupAi: { projectLabel: null, directCommanders: [] },
    },
    me: "me" as LanGroupMemberId,
    members: [],
    messages: [],
    tasks: [],
    drafts: [],
    lastSeq,
    readSeq: 0,
    inviteUrl: null,
  }) as unknown as LanGroupSnapshot;

class FakeSocket {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose: ((event: { readonly code?: number }) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {}
  close() {
    this.closed = true;
  }
  send(envelope: LanGroupEventEnvelope) {
    this.onmessage?.({ data: JSON.stringify(envelope) });
  }
}

/** A group port that answers snapshots from a queue and records every socket opened. */
function setup(snapshots: Array<LanGroupSnapshot | number>) {
  const sockets: FakeSocket[] = [];
  const fetch = vi.fn(async (url: string) => {
    const next = snapshots.shift();
    if (next === undefined) throw new Error(`unexpected request ${url}`);
    return typeof next === "number"
      ? new Response(JSON.stringify({ code: "unauthorized", message: "not a member" }), {
          status: next,
        })
      : new Response(JSON.stringify(next), { status: 200 });
  });
  const client = createBrowserLanGroupClient({
    fetch,
    openSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    origin: "https://192.168.1.24:3774",
  });
  const items: LanGroupStreamItem[] = [];
  const errors: unknown[] = [];
  const describeItems = () =>
    items.map((item) =>
      item.type === "snapshot"
        ? `snapshot@${item.snapshot.lastSeq}`
        : item.type === "event"
          ? `${item.envelope.event.type}@${item.envelope.seq}`
          : item.state,
    );
  return { client, fetch, sockets, items, errors, describeItems };
}

const message = (seq: number): LanGroupEventEnvelope =>
  ({
    seq,
    event: {
      type: "message.upserted",
      message: {
        id: `m${seq}`,
        seq,
        author: { type: "member", memberId: "owner" },
        text: "hi",
        mentions: [],
        replyTo: null,
        card: null,
        createdAt: "2026-12-04T00:00:00.000Z",
        updatedAt: "2026-12-04T00:00:00.000Z",
      },
    },
  }) as unknown as LanGroupEventEnvelope;

describe("createBrowserLanGroupClient subscribeGroup", () => {
  it("reconnects after a drop from the last event it saw", async () => {
    using _timers = fakeTimers();
    const port = setup([snapshot(4)]);
    const stop = port.client.subscribeGroup(GROUP, (item) => port.items.push(item));
    await vi.advanceTimersByTimeAsync(0);
    expect(port.sockets[0]?.url).toBe(
      "wss://192.168.1.24:3774/lan-group/v1/events?group=g1&after=4",
    );
    port.sockets[0]?.onopen?.({});
    port.sockets[0]?.send(message(5));
    port.sockets[0]?.send(message(5));
    port.sockets[0]?.onclose?.({});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(port.sockets[1]?.url).toBe(
      "wss://192.168.1.24:3774/lan-group/v1/events?group=g1&after=5",
    );
    port.sockets[1]?.onopen?.({});
    expect(port.fetch).toHaveBeenCalledTimes(1);
    expect(port.describeItems()).toEqual([
      "snapshot@4",
      "connected",
      "message.upserted@5",
      "reconnecting",
      "connected",
    ]);
    stop();
    expect(port.sockets[1]?.closed).toBe(true);
  });

  it("on a resync keeps the socket, reconnects in the meantime and replays what came after", async () => {
    using _timers = fakeTimers();
    const port = setup([snapshot(4), snapshot(90)]);
    port.client.subscribeGroup(GROUP, (item) => port.items.push(item));
    await vi.advanceTimersByTimeAsync(0);
    expect(port.fetch.mock.calls[0]?.[0]).toBe(
      "https://192.168.1.24:3774/lan-group/v1/snapshot?group=g1",
    );
    port.sockets[0]?.onopen?.({});
    port.sockets[0]?.send({ seq: 91, event: { type: "resync.required" } });
    // Live events keep coming while the new snapshot loads; those it already has are dropped.
    port.sockets[0]?.send(message(90));
    port.sockets[0]?.send(message(92));
    await vi.advanceTimersByTimeAsync(0);
    expect(port.sockets).toHaveLength(1);
    expect(port.sockets[0]?.closed).toBe(false);
    port.sockets[0]?.send(message(93));
    expect(port.describeItems()).toEqual([
      "snapshot@4",
      "connected",
      "reconnecting",
      "snapshot@90",
      "message.upserted@92",
      "connected",
      "message.upserted@93",
    ]);
  });

  it("goes back to reconnecting when the socket drops before it opens again", async () => {
    using _timers = fakeTimers();
    const port = setup([snapshot(4), snapshot(4)]);
    port.client.subscribeGroup(GROUP, (item) => port.items.push(item));
    await vi.advanceTimersByTimeAsync(0);
    port.sockets[0]?.onopen?.({});
    port.sockets[0]?.onclose?.({ code: 1006 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(port.describeItems()).toEqual(["snapshot@4", "connected", "reconnecting"]);
  });

  it("stops for good once removed, and does not retry a membership refusal", async () => {
    using _timers = fakeTimers();
    const removed = setup([snapshot(1)]);
    removed.client.subscribeGroup(GROUP, (item) => removed.items.push(item));
    await vi.advanceTimersByTimeAsync(0);
    removed.sockets[0]?.onopen?.({});
    removed.sockets[0]?.send({ seq: 2, event: { type: "you.removed" } });
    removed.sockets[0]?.onclose?.({ code: 4001 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(removed.sockets).toHaveLength(1);
    expect(removed.describeItems()).toEqual(["snapshot@1", "connected", "you.removed@2"]);

    const outsider = setup([401]);
    outsider.client.subscribeGroup(
      GROUP,
      (item) => outsider.items.push(item),
      (error) => outsider.errors.push(error),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(outsider.fetch).toHaveBeenCalledTimes(1);
    expect(outsider.describeItems()).toEqual(["offline"]);
    expect(outsider.errors.map(isLanGroupMembershipError)).toEqual([true]);

    // Removed while the socket was down: the closing code says so even if the event was lost.
    const dropped = setup([snapshot(1)]);
    dropped.client.subscribeGroup(
      GROUP,
      (item) => dropped.items.push(item),
      (error) => dropped.errors.push(error),
    );
    await vi.advanceTimersByTimeAsync(0);
    dropped.sockets[0]?.onopen?.({});
    dropped.sockets[0]?.onclose?.({ code: 4001 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dropped.sockets).toHaveLength(1);
    expect(dropped.describeItems()).toEqual(["snapshot@1", "connected", "offline"]);
    expect(dropped.errors.map(isLanGroupMembershipError)).toEqual([true]);
  });
});

describe("createBrowserLanGroupClient join", () => {
  it("joins with the code from a whole invite link and refuses one missing its fingerprint", async () => {
    const port = setup([]);
    const joined = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ groupId: "g1", memberId: "me", credential: "", snapshot: snapshot(0) }),
    );
    const client = createBrowserLanGroupClient({
      fetch: joined,
      openSocket: () => new FakeSocket(""),
      origin: "https://192.168.1.24:3774",
    });
    const link = `https://192.168.1.24:3774/lan-group/join#code=abc&fp=${"a".repeat(64)}`;
    await expect(client.join({ inviteUrl: link, name: "Wang" })).resolves.toEqual({
      groupId: "g1",
    });
    expect(JSON.parse(String(joined.mock.calls[0]?.[1]?.body))).toEqual({
      inviteCode: "abc",
      name: "Wang",
      client: "browser",
      offersAi: false,
    });
    await expect(
      client.join({ inviteUrl: "https://192.168.1.24:3774/lan-group/join#code=abc", name: "Wang" }),
    ).rejects.toThrow(/incomplete/);
    expect(port.fetch).not.toHaveBeenCalled();
  });
});
