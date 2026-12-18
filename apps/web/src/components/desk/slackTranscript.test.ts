// oxlint-disable effecttsgo/node-builtin-import -- Vite dev middleware and its disk tests run outside the Effect runtime.
import { readWatch } from "../../../vite/deskSlackWatch";
import { createSlackFeedback } from "../../../vite/deskSlackFeedback";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { createSlackTranscripts } from "../../../vite/deskSlackTranscript";

it("reopens from disk, catches up from the newest reply and pages before the oldest reply", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desk-transcripts-"));
  try {
    const card = { channel: "C1", threadTs: "100.0" };
    const calls: Record<string, string>[] = [];
    const store = () =>
      createSlackTranscripts(dir, async (method, params) => {
        if (method === "conversations.info") return { channel: { name: "team" } };
        if (method === "users.info") return { user: { profile: { display_name: "Ada" } } };
        calls.push(params);
        const replies = params.latest ? ["101.0"] : params.oldest ? ["103.0"] : ["102.0"];
        return {
          has_more: calls.length === 1,
          messages: ["100.0", ...replies].map((ts) => ({ ts, user: "U1", text: "Hi" })),
        };
      });
    expect(store().cached(card)).toBeNull();
    const first = await store().sync(card, "latest");
    expect(first.hasOlder).toBe(true);
    expect(first.users.U1?.name).toBe("Ada");
    expect(store().cached(card)).toEqual(first);
    expect(await store().cardDetails(card, "102.0")).toEqual({
      channelName: "team",
      sender: { name: "Ada" },
    });
    expect(calls).toHaveLength(1);
    expect(NodeFS.statSync(NodePath.join(dir, "C1-100.0.json")).mode & 0o777).toBe(0o600);
    const fresh = await store().sync(card, "latest");
    expect(calls[1]?.oldest).toBe("102.0");
    expect(fresh.hasOlder).toBe(true);
    const full = await store().sync(card, "older");
    expect(calls[2]?.latest).toBe("102.0");
    expect(full.messages.map((m) => m.ts)).toEqual(["100.0", "101.0", "102.0", "103.0"]);
    expect(full.hasOlder).toBe(false);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it("fills in cached authors and mentions after profile access is granted", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desk-profiles-"));
  try {
    let allowed = false;
    const store = createSlackTranscripts(dir, async (method, params) => {
      if (method === "conversations.info") return { channel: { name: "team" } };
      if (method === "users.info")
        return allowed
          ? {
              user: {
                profile: {
                  display_name: "Name " + params.user,
                  image_48: "https://avatars.slack-edge.com/photo.png",
                },
              },
            }
          : { error: "missing_scope" };
      return { messages: params.oldest ? [] : [{ ts: "100.0", user: "U1", text: "Hi <@U2>" }] };
    });
    const key = { channel: "C1", threadTs: "100.0" };
    expect((await store.sync(key, "latest")).users).toEqual({});
    allowed = true;
    const refreshed = await store.sync(key, "latest");
    expect(refreshed.users.U1?.name).toBe("Name U1");
    expect(refreshed.users.U2?.name).toBe("Name U2");
    expect(store.cached(key)?.users.U1?.avatar).toBe("https://avatars.slack-edge.com/photo.png");
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it("updates just the selected reply, preserves the cached counts on failure and rejects unknown messages", async () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desk-reactions-"));
  try {
    const key = { channel: "C1", threadTs: "100.0" };
    const calls: string[] = [];
    const store = createSlackTranscripts(dir, async (method, params) => {
      if (method === "conversations.info") return { channel: { name: "team" } };
      if (method === "conversations.replies")
        return {
          messages: [
            { ts: "100.0" },
            { ts: "101.0", reactions: [{ name: "eyes", count: 2, users: ["U1", "U2"] }] },
          ],
        };
      if (method === "auth.test") return { user_id: "U1" };
      calls.push(method);
      expect(params.channel).toBe("C1");
      expect(params.timestamp).toBe("101.0");
      if (method === "reactions.remove") return { ok: true };
      if (method === "reactions.get")
        return { message: { reactions: [{ name: "eyes", count: 1, users: ["U2"] }] } };
      throw Error("Rejected");
    });
    const first = await store.sync(key, "latest");
    expect(first.messages[1]?.reactions[0]?.mine).toBe(true);
    const updated = await store.react(key, "101.0", "eyes", "remove");
    expect(updated).toEqual([{ name: "eyes", count: 1, mine: false }]);
    await expect(store.react(key, "101.0", "eyes", "add")).rejects.toThrow();
    await expect(store.react(key, "999.0", "eyes", "add")).rejects.toThrow();
    expect(store.cached(key)?.messages[1]?.reactions).toEqual(updated);
    expect(calls).toEqual(["reactions.remove", "reactions.get", "reactions.add"]);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps decisions on the exact ask across restarts without suppressing new requests", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "desk-decisions-"));
  try {
    const store = () => createSlackFeedback(dir, "T1");
    const item = {
      id: "card",
      channel: "C1",
      threadTs: "100.0",
      messageTs: "101.0",
      title: "Can you help?",
      reason: "Direct request",
    };
    const good = store().update(item, { action: "valuable", version: 0 });
    expect(good).toMatchObject({ rating: "valuable", status: "active" });
    const note = store().update(item, {
      action: "note",
      version: good.version,
      note: "Needs a decision",
    });
    const done = store().update(item, { action: "done", version: note.version });
    expect(store().get(item)).toMatchObject({
      status: "done",
      rating: "valuable",
      note: "Needs a decision",
    });
    expect(store().recent()).toEqual([
      {
        channel: "C1",
        threadTs: "100.0",
        reason: item.reason,
        rating: "valuable",
        note: "Needs a decision",
      },
    ]);
    expect(store().get({ ...item, title: "Edited" })).toEqual(done);
    expect(store().get({ ...item, messageTs: "102.0" })).toBeUndefined();
    expect(createSlackFeedback(dir, "T2").get(item)).toBeUndefined();
    expect(() => store().update(item, { action: "restore", version: good.version })).toThrow();
    const restored = store().update(item, { action: "restore", version: done.version });
    expect(restored).toMatchObject({ status: "active", rating: "valuable" });
    const rejected = store().update(item, { action: "reject", version: restored.version });
    expect(rejected).toMatchObject({ status: "rejected", rating: "irrelevant" });
    expect(store().recent()[0]).toMatchObject({ rating: "irrelevant", note: "" });
    const undone = store().update(item, { action: "undo", version: rejected.version });
    expect(undone).toMatchObject({
      status: "active",
      rating: "valuable",
      note: "Needs a decision",
    });
    const clear = store().update(item, { action: "clear", version: undone.version });
    const neutral = store().update(item, { action: "done", version: clear.version });
    expect(neutral.rating).toBeNull();
    expect(store().recent()).toEqual([]);
    for (let i = 0; i < 10; i++) {
      store().update(
        { ...item, threadTs: String(200 + i) + ".0" },
        { action: "valuable", version: 0 },
      );
    }
    expect(store().recent()).toHaveLength(8);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it("watches named channel authors and Kernel cases without bringing in DMs, other senders or routine replies", async () => {
  const config = {
    workspace: "T1",
    people: ["U1"],
    support: ["U2"],
    kernel: "C1",
    minUsd: 25000,
    openHours: 72,
  };
  const now = Date.parse("2026-12-18T15:00:00Z");
  const hit = (user: string, id: string, text: string, offset: number) => ({
    user,
    channel: { id },
    text,
    ts: String(now / 1000 - offset) + ".1",
    permalink: "https://team.slack.com/archives/" + id + "/p123?thread_ts=100.1",
  });
  const messages = [
    hit("U1", "C2", "Q1 planning starts tomorrow", 1),
    hit("U1", "D1", "Q1 planning starts tomorrow", 2),
    hit("U3", "C3", "launch decision", 3),
    hit("U2", "C1", "142k$ AML flagged transaction", 4),
    hit("U2", "C4", "Stuck deposit", 5),
    hit("U1", "C5", "thanks", 6),
    { ...hit("U2", "C1", "$25,000", 7), thread_ts: "101.1" },
    { ...hit("U2", "C1", "$24,999", 8), thread_ts: "102.1" },
    { ...hit("U1", "C5", "Q1 planning starts tomorrow", 9), channel: { id: "G1", is_mpim: true } },
  ];
  const result = await readWatch(
    config,
    now,
    "UEVAN",
    undefined,
    async () => ({ matches: messages, pagination: { page_count: 1 } }),
    async () => null,
  );
  expect(result.items.map((m) => [m.channel, m.threadTs, m.watch]).sort()).toEqual([
    ["C1", "100.1", "support"],
    ["C1", "101.1", "support"],
    ["C2", "100.1", "context"],
  ]);
  expect(result.items.find((x) => x.channel === "C1")?.reason).toContain("AML");
});

it("rechecks linked cases as they age and retries an incomplete source without losing other matches", async () => {
  const config = {
    workspace: "T1",
    people: ["U1"],
    support: ["U2"],
    kernel: "C1",
    minUsd: 25000,
    openHours: 72,
  };
  const now = Date.parse("2026-12-18T15:00:00Z");
  const hit = {
    user: "U2",
    channel: { id: "C1" },
    text: "Update https://secure.helpscout.net/conversation/1234/567",
    ts: String(now / 1000 - 1) + ".1",
  };
  const ticket = { status: "active", createdAt: new Date(now - 71 * 3600000).toISOString() };
  const first = await readWatch(
    config,
    now,
    "UEVAN",
    undefined,
    async ({ query }) => {
      if (query?.includes("U1")) throw Error("Unavailable");
      return { matches: [hit], pagination: { page_count: 1 } };
    },
    async () => ticket,
  );
  expect(first.incomplete).toBe(true);
  expect(first.state.covered.U1).toBeUndefined();
  expect(first.items).toHaveLength(0);
  const empty = async () => ({ matches: [], pagination: { page_count: 0 } });
  const later = await readWatch(
    config,
    now + 3600000,
    "UEVAN",
    first.state,
    empty,
    async () => ticket,
  );
  expect(later.items[0]?.reason).toContain("3d");
  const closed = await readWatch(config, now + 7200000, "UEVAN", later.state, empty, async () => ({
    ...ticket,
    status: "closed",
  }));
  expect(closed.items).toHaveLength(0);
  expect(closed.state.cases).toEqual({});
});
