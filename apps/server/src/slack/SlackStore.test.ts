import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  layer,
  SlackStore,
  type SlackStoredListEntry,
  type SlackStoredMessage,
  type SlackStoredPerson,
  type SlackStoreChange,
  type SlackStoreError,
  type SlackStoredConversation,
} from "./SlackStore.ts";

const database = layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const test = (
  name: string,
  body: () => Effect.Effect<void, SlackStoreError, SlackStore | Scope.Scope>,
) => it.effect(name, () => body().pipe(Effect.provide(database)));

const message = (
  overrides: Partial<SlackStoredMessage> & Pick<SlackStoredMessage, "ts">,
): SlackStoredMessage => ({
  channelId: "C1",
  threadTs: null,
  userId: "U1",
  authorName: null,
  text: "hello",
  subtype: null,
  files: [],
  reactions: [],
  replyCount: 0,
  replyUserIds: [],
  latestReplyTs: null,
  editedTs: null,
  permalink: null,
  fetchedAt: 1,
  ...overrides,
});

const entry = (
  overrides: Partial<SlackStoredListEntry> & Pick<SlackStoredListEntry, "sortTs">,
): SlackStoredListEntry => ({
  tab: "dms",
  channelId: "C1",
  threadTs: null,
  reason: null,
  ...overrides,
});

const person = (id: string, overrides: Partial<SlackStoredPerson> = {}): SlackStoredPerson => ({
  id,
  name: `${id}-name`,
  displayName: null,
  realName: null,
  avatarUrl: null,
  isBot: false,
  deleted: false,
  updatedAt: 10,
  ...overrides,
});

const tsOf = (rows: ReadonlyArray<SlackStoredMessage>) => rows.map((row) => row.ts);

// A People change is the marker that nothing else was published before it.
const watch = Effect.gen(function* () {
  const store = yield* SlackStore;
  const queue = yield* Stream.toQueue(store.changes, { capacity: "unbounded" });
  yield* Effect.yieldNow;
  // The change stream never ends, so a Done here is a bug in the test.
  const take = Queue.take(queue).pipe(Effect.orDie);
  const next = (count: number) => Effect.all(Array.from({ length: count }, () => take));
  const nothingBeforeMarker = Effect.gen(function* () {
    yield* store.upsertPeople([person("MARKER")]);
    assert.deepEqual(yield* take, { _tag: "People" });
  });
  return { store, next, nothingBeforeMarker };
});

const messagesChange = (
  channelId: string,
  threadTs: string | null,
  latestTs: string,
): SlackStoreChange => ({ _tag: "Messages", channelId, threadTs, latestTs });

test("returns the newest page oldest-first and pages back strictly before beforeTs", () =>
  Effect.gen(function* () {
    const store = yield* SlackStore;
    yield* store.upsertMessages(
      [1, 2, 3, 4, 5].map((n) => message({ ts: `1700000001.00000${n}`, text: `m${n}` })),
    );

    assert.deepEqual(tsOf(yield* store.messages({ channelId: "C1", threadTs: null, limit: 3 })), [
      "1700000001.000003",
      "1700000001.000004",
      "1700000001.000005",
    ]);
    assert.deepEqual(
      tsOf(
        yield* store.messages({
          channelId: "C1",
          threadTs: null,
          beforeTs: "1700000001.000004",
          limit: 2,
        }),
      ),
      ["1700000001.000002", "1700000001.000003"],
    );
    assert.deepEqual(
      yield* store.messages({
        channelId: "C1",
        threadTs: null,
        beforeTs: "1700000001.000001",
        limit: 10,
      }),
      [],
    );
    assert.deepEqual(yield* store.messages({ channelId: "C1", threadTs: null, limit: 0 }), []);
    assert.deepEqual(yield* store.messages({ channelId: "C2", threadTs: null, limit: 10 }), []);
  }));

test("orders by time, not by text, across seconds widths and fractions", () =>
  Effect.gen(function* () {
    const store = yield* SlackStore;
    yield* store.upsertMessages([
      message({ ts: "1700000001.000010" }),
      message({ ts: "999999999.000001" }),
      message({ ts: "1700000001.000002" }),
    ]);

    assert.deepEqual(tsOf(yield* store.messages({ channelId: "C1", threadTs: null, limit: 10 })), [
      "999999999.000001",
      "1700000001.000002",
      "1700000001.000010",
    ]);
    assert.deepEqual(
      tsOf(
        yield* store.messages({
          channelId: "C1",
          threadTs: null,
          beforeTs: "1700000001.000002",
          limit: 10,
        }),
      ),
      ["999999999.000001"],
    );
  }));

test("round-trips every message field and keeps one row per message", () =>
  Effect.gen(function* () {
    const store = yield* SlackStore;
    const full = message({
      ts: "1700000001.000001",
      threadTs: "1700000001.000001",
      authorName: "Ada",
      text: "see *this*",
      subtype: "file_share",
      files: [{ name: "a.png", permalink: "https://files.example/a.png" }, { name: "b.txt" }],
      reactions: [{ name: "eyes", count: 2, userIds: ["U1", "U2"] }],
      replyCount: 3,
      replyUserIds: ["U2", "U3"],
      latestReplyTs: "1700000009.000001",
      editedTs: "1700000002.000001",
      permalink: "https://slack.example/p1",
      fetchedAt: 42,
    });
    yield* store.upsertMessages([full]);
    yield* store.upsertMessages([{ ...full, text: "edited", fetchedAt: 43 }]);

    assert.deepEqual(yield* store.messages({ channelId: "C1", threadTs: null, limit: 10 }), [
      { ...full, text: "edited", fetchedAt: 43 },
    ]);
  }));

test("keeps a thread reply out of the channel page and in the thread page", () =>
  Effect.gen(function* () {
    const store = yield* SlackStore;
    const parent = "1700000001.000001";
    yield* store.upsertMessages([
      message({ ts: parent, threadTs: parent, replyCount: 1 }),
      message({ ts: "1700000002.000001", threadTs: parent, text: "reply" }),
      message({ ts: "1700000003.000001", text: "later top level" }),
    ]);

    assert.deepEqual(tsOf(yield* store.messages({ channelId: "C1", threadTs: null, limit: 10 })), [
      parent,
      "1700000003.000001",
    ]);
    assert.deepEqual(
      tsOf(yield* store.messages({ channelId: "C1", threadTs: parent, limit: 10 })),
      [parent, "1700000002.000001"],
    );
    assert.deepEqual(yield* store.messages({ channelId: "C2", threadTs: parent, limit: 10 }), []);
  }));

test("publishes one Messages change per conversation touched, after the write commits", () =>
  Effect.gen(function* () {
    const { store, next, nothingBeforeMarker } = yield* watch;
    yield* store.upsertMessages([
      message({ ts: "1700000001.000001" }),
      message({ ts: "1700000003.000001" }),
      message({ ts: "1700000002.000001" }),
      message({ channelId: "C2", ts: "1700000001.500000" }),
    ]);

    assert.deepEqual(yield* next(2), [
      messagesChange("C1", null, "1700000003.000001"),
      messagesChange("C2", null, "1700000001.500000"),
    ]);
    yield* nothingBeforeMarker;
  }));

test("publishes a reply on its thread only, and a thread parent on the channel and the thread", () =>
  Effect.gen(function* () {
    const { store, next, nothingBeforeMarker } = yield* watch;
    const parent = "1700000001.000001";
    yield* store.upsertMessages([message({ ts: "1700000002.000001", threadTs: parent })]);
    assert.deepEqual(yield* next(1), [messagesChange("C1", parent, "1700000002.000001")]);

    yield* store.upsertMessages([message({ ts: parent, threadTs: parent, replyCount: 1 })]);
    assert.deepEqual(yield* next(2), [
      messagesChange("C1", null, parent),
      messagesChange("C1", parent, parent),
    ]);
    yield* nothingBeforeMarker;
  }));

test("publishes nothing when a message is written again with the same content", () =>
  Effect.gen(function* () {
    const { store, next, nothingBeforeMarker } = yield* watch;
    const original = message({
      ts: "1700000001.000001",
      files: [{ name: "a" }],
      reactions: [{ name: "x", count: 1, userIds: ["U1"] }],
    });
    yield* store.upsertMessages([original]);
    assert.deepEqual(yield* next(1), [messagesChange("C1", null, original.ts)]);

    yield* store.upsertMessages([{ ...original, fetchedAt: 99 }]);
    yield* nothingBeforeMarker;

    yield* store.upsertMessages([
      { ...original, reactions: [{ name: "x", count: 2, userIds: ["U1", "U2"] }] },
    ]);
    assert.deepEqual(yield* next(1), [messagesChange("C1", null, original.ts)]);
    yield* store.upsertMessages([{ ...original, editedTs: "1700000005.000001" }]);
    assert.deepEqual(yield* next(1), [messagesChange("C1", null, original.ts)]);
  }));

test("publishes nothing and stores nothing when a batch fails", () =>
  Effect.gen(function* () {
    const { store, nothingBeforeMarker } = yield* watch;
    const failure = yield* store
      .upsertMessages([
        message({ ts: "1700000001.000001" }),
        message({ ts: "1700000002.000001", fetchedAt: Number.NaN }),
      ])
      .pipe(Effect.flip, Effect.orDie);

    assert.strictEqual(failure._tag, "PersistenceSqlError");
    assert.deepEqual(yield* store.messages({ channelId: "C1", threadTs: null, limit: 10 }), []);
    yield* nothingBeforeMarker;
  }));

test("removes a message and publishes where it appeared, and ignores one it never had", () =>
  Effect.gen(function* () {
    const { store, next, nothingBeforeMarker } = yield* watch;
    const parent = "1700000001.000001";
    yield* store.upsertMessages([
      message({ ts: parent, threadTs: parent }),
      message({ ts: "1700000002.000001", threadTs: parent }),
    ]);
    yield* next(2);

    yield* store.removeMessage("C1", "1700000002.000001");
    assert.deepEqual(yield* next(1), [messagesChange("C1", parent, "1700000002.000001")]);
    assert.deepEqual(
      tsOf(yield* store.messages({ channelId: "C1", threadTs: parent, limit: 10 })),
      [parent],
    );

    yield* store.removeMessage("C1", "1700000002.000001");
    yield* store.removeMessage("C9", parent);
    yield* nothingBeforeMarker;
    assert.deepEqual(tsOf(yield* store.messages({ channelId: "C1", threadTs: null, limit: 10 })), [
      parent,
    ]);
  }));

test("returns the newest message of each conversation, keyed by channel and thread", () =>
  Effect.gen(function* () {
    const store = yield* SlackStore;
    const parent = "1700000001.000001";
    yield* store.upsertMessages([
      message({ ts: parent, threadTs: parent }),
      message({ ts: "1700000002.000001", threadTs: parent }),
      message({ ts: "1700000003.000001" }),
      message({ channelId: "C2", ts: "1700000005.000001" }),
    ]);

    const latest = yield* store.latestMessages([
      { channelId: "C1", threadTs: null },
      { channelId: "C1", threadTs: parent },
      { channelId: "C2", threadTs: null },
      { channelId: "C3", threadTs: null },
      { channelId: "C2", threadTs: "1700000000.000001" },
    ]);

    assert.deepEqual(
      [...latest].map(([key, value]) => [key, value.ts]),
      [
        ["C1:", "1700000003.000001"],
        [`C1:${parent}`, "1700000002.000001"],
        ["C2:", "1700000005.000001"],
      ],
    );
  }));

test("deletes older messages except those a list entry's sortTs points at", () =>
  Effect.gen(function* () {
    const store = yield* SlackStore;
    yield* store.upsertMessages([
      message({ ts: "999999999.000001", text: "nine-digit seconds, older than the cutoff" }),
      message({ ts: "1700000001.000001", text: "old" }),
      message({ ts: "1700000002.000001", text: "old, listed" }),
      message({ ts: "1700000003.000001", text: "old, listed in another channel only" }),
      message({ channelId: "C2", ts: "1700000003.000001", text: "other channel" }),
      message({ ts: "1700000010.000000", text: "exactly at the cutoff" }),
      message({ ts: "1700000011.000001", text: "newer" }),
    ]);
    yield* store.upsertListEntries([
      entry({ sortTs: "1700000002.000001" }),
      entry({ tab: "threads", channelId: "C2", sortTs: "1700000003.000001" }),
    ]);

    assert.strictEqual(yield* store.pruneMessagesOlderThan("1700000010.000000"), 3);

    const texts = (channelId: string) =>
      store
        .messages({ channelId, threadTs: null, limit: 10 })
        .pipe(Effect.map((rows) => rows.map((row) => row.text)));
    assert.deepEqual(yield* texts("C1"), ["old, listed", "exactly at the cutoff", "newer"]);
    assert.deepEqual(yield* texts("C2"), ["other channel"]);
    assert.strictEqual(yield* store.pruneMessagesOlderThan("1700000010.000000"), 0);
  }));

test("keeps the parent of a listed thread, whose entry sorts by its latest reply", () =>
  Effect.gen(function* () {
    const store = yield* SlackStore;
    const parent = "1700000001.000001";
    yield* store.upsertMessages([
      message({ ts: parent, threadTs: parent, text: "parent", replyCount: 1 }),
      message({ ts: "1700000002.000001", threadTs: parent, text: "old reply" }),
      message({ ts: "1700000004.000001", text: "unrelated" }),
      message({ channelId: "C2", ts: parent, threadTs: parent, text: "same ts, unlisted channel" }),
    ]);
    yield* store.upsertListEntries([
      entry({ tab: "threads", threadTs: parent, sortTs: "1700000020.000001" }),
    ]);

    assert.strictEqual(yield* store.pruneMessagesOlderThan("1700000010.000000"), 3);
    assert.deepEqual(
      tsOf(yield* store.messages({ channelId: "C1", threadTs: parent, limit: 10 })),
      [parent],
    );
  }));

test("raises a pruned conversation's history sync to the cutoff", () =>
  Effect.gen(function* () {
    const store = yield* SlackStore;
    const cutoff = "1700000010.000000";
    const parent = "1700000001.000001";
    const sync = (oldestTs: string | null) => ({
      syncedAt: 1,
      oldestTs,
      complete: true,
      newestSyncedTs: null,
    });
    const top = { channelId: "C1", threadTs: null };
    const thread = { channelId: "C1", threadTs: parent };
    const untouched = { channelId: "C2", threadTs: null };
    const recent = { channelId: "C3", threadTs: null };
    const inProgress = { channelId: "C4", threadTs: null };
    yield* store.upsertMessages([
      message({ ts: "1700000002.000001" }),
      message({ ts: parent, threadTs: parent, replyCount: 1 }),
      message({ ts: "1700000003.000001", threadTs: parent }),
      message({ channelId: "C3", ts: "1700000011.000001" }),
      message({ channelId: "C4", ts: "1700000002.000001" }),
    ]);
    yield* store.setHistorySync(top, sync("0.000000"));
    yield* store.setHistorySync(thread, sync("0.000000"));
    yield* store.setHistorySync(untouched, sync("0.000000"));
    yield* store.setHistorySync(recent, sync("0.000000"));
    yield* store.setHistorySync(inProgress, sync(null));

    yield* store.pruneMessagesOlderThan(cutoff);

    const oldestOf = (ref: { channelId: string; threadTs: string | null }) =>
      store.historySync(ref).pipe(Effect.map(Option.map((value) => value.oldestTs)));
    assert.deepEqual(yield* oldestOf(top), Option.some(cutoff));
    assert.deepEqual(yield* oldestOf(thread), Option.some(cutoff));
    assert.deepEqual(yield* oldestOf(untouched), Option.some("0.000000"));
    assert.deepEqual(yield* oldestOf(recent), Option.some("0.000000"));
    assert.deepEqual(yield* oldestOf(inProgress), Option.some(null));
  }));

test("replaces one tab's entries, records its fetch time and publishes that tab", () =>
  Effect.gen(function* () {
    const { store, next, nothingBeforeMarker } = yield* watch;
    yield* store.replaceListEntries(
      "dms",
      [entry({ channelId: "D1", sortTs: "1700000001.000001", reason: "dm" })],
      100,
    );
    yield* store.replaceListEntries(
      "threads",
      [
        entry({
          tab: "threads",
          channelId: "C1",
          threadTs: "1700000000.000001",
          sortTs: "1700000004.000001",
          reason: "thread",
        }),
      ],
      200,
    );
    assert.deepEqual(yield* next(2), [
      { _tag: "Lists", tabs: ["dms"] },
      { _tag: "Lists", tabs: ["threads"] },
    ]);

    yield* store.replaceListEntries(
      "dms",
      [
        entry({ channelId: "D2", sortTs: "999999999.000001" }),
        entry({ channelId: "D3", sortTs: "1700000009.000001", reason: "mention" }),
        entry({ tab: "threads", channelId: "C9", sortTs: "1700000099.000001" }),
      ],
      300,
    );
    assert.deepEqual(yield* next(1), [{ _tag: "Lists", tabs: ["dms"] }]);

    assert.deepEqual(yield* store.listEntries("dms"), {
      entries: [
        entry({ channelId: "D3", sortTs: "1700000009.000001", reason: "mention" }),
        entry({ channelId: "D2", sortTs: "999999999.000001" }),
      ],
      fetchedAt: Option.some(300),
    });
    assert.deepEqual(yield* store.listEntries("threads"), {
      entries: [
        entry({
          tab: "threads",
          channelId: "C1",
          threadTs: "1700000000.000001",
          sortTs: "1700000004.000001",
          reason: "thread",
        }),
      ],
      fetchedAt: Option.some(200),
    });
    assert.deepEqual(yield* store.listEntries("channels"), {
      entries: [],
      fetchedAt: Option.none(),
    });

    yield* store.replaceListEntries("dms", [], 400);
    assert.deepEqual(yield* store.listEntries("dms"), { entries: [], fetchedAt: Option.some(400) });
    assert.strictEqual((yield* store.listEntries("threads")).entries.length, 1);
    assert.deepEqual(yield* next(1), [{ _tag: "Lists", tabs: ["dms"] }]);
    yield* nothingBeforeMarker;
  }));

test("upserts list entries across tabs, publishing each tab touched once", () =>
  Effect.gen(function* () {
    const { store, next, nothingBeforeMarker } = yield* watch;
    yield* store.replaceListEntries(
      "dms",
      [entry({ channelId: "D1", sortTs: "1700000001.000001" })],
      1,
    );
    yield* next(1);

    yield* store.upsertListEntries([
      entry({
        tab: "threads",
        channelId: "C1",
        threadTs: "1700000000.000001",
        sortTs: "1700000002.000001",
      }),
      entry({ channelId: "D1", sortTs: "1700000005.000001", reason: "dm" }),
      entry({
        tab: "threads",
        channelId: "C2",
        threadTs: "1700000000.000002",
        sortTs: "1700000003.000001",
      }),
    ]);
    assert.deepEqual(yield* next(1), [{ _tag: "Lists", tabs: ["threads", "dms"] }]);

    assert.deepEqual((yield* store.listEntries("dms")).entries, [
      entry({ channelId: "D1", sortTs: "1700000005.000001", reason: "dm" }),
    ]);
    assert.deepEqual(
      (yield* store.listEntries("threads")).entries.map((row) => row.channelId),
      ["C2", "C1"],
    );
    yield* store.upsertListEntries([]);
    yield* nothingBeforeMarker;
  }));

test("stores people with their flags, publishes a change and answers only the ids asked", () =>
  Effect.gen(function* () {
    const { store, next } = yield* watch;
    const ada = person("U1", {
      displayName: "Ada",
      realName: "Ada L",
      avatarUrl: "https://avatars.slack-edge.com/ada_72.png",
    });
    const bot = person("U2", { isBot: true, deleted: true });
    yield* store.upsertPeople([ada, bot]);
    assert.deepEqual(yield* next(1), [{ _tag: "People" }]);

    assert.deepEqual(
      yield* store.people(["U1", "U2", "U404"]),
      new Map([
        ["U1", ada],
        ["U2", bot],
      ]),
    );
    assert.deepEqual(yield* store.people(["U2"]), new Map([["U2", bot]]));
    assert.deepEqual(yield* store.people([]), new Map());

    yield* store.upsertPeople([{ ...ada, displayName: null, updatedAt: 11 }]);
    assert.deepEqual((yield* store.people(["U1"])).get("U1"), {
      ...ada,
      displayName: null,
      updatedAt: 11,
    });
  }));

test("stores conversations with their nulls and flags", () =>
  Effect.gen(function* () {
    const store = yield* SlackStore;
    const channel: SlackStoredConversation = {
      id: "C1",
      kind: "private-channel",
      name: "dev",
      topic: "ship it",
      teamId: "T1",
      dmUserId: null,
      lastReadTs: "1700000001.000001",
      unreadCount: 3,
      latestTs: "1700000002.000001",
      readable: true,
      updatedAt: 5,
    };
    const dm: SlackStoredConversation = {
      id: "D1",
      kind: "dm",
      name: null,
      topic: null,
      teamId: null,
      dmUserId: "U2",
      lastReadTs: null,
      unreadCount: null,
      latestTs: null,
      readable: false,
      updatedAt: 6,
    };
    yield* store.upsertConversations([channel, dm]);

    assert.deepEqual(
      yield* store.conversations(["C1", "D1", "C404"]),
      new Map([
        ["C1", channel],
        ["D1", dm],
      ]),
    );
    yield* store.upsertConversations([{ ...channel, unreadCount: 0 }]);
    assert.strictEqual((yield* store.conversations(["C1"])).get("C1")?.unreadCount, 0);
    assert.deepEqual(yield* store.conversations([]), new Map());
  }));

test("remembers when the directory last loaded", () =>
  Effect.gen(function* () {
    const store = yield* SlackStore;
    assert.deepEqual(yield* store.directoryLoadedAt, Option.none());
    yield* store.setDirectoryLoadedAt(1_700_000_000_000);
    assert.deepEqual(yield* store.directoryLoadedAt, Option.some(1_700_000_000_000));
    yield* store.setDirectoryLoadedAt(1_700_000_005_000);
    assert.deepEqual(yield* store.directoryLoadedAt, Option.some(1_700_000_005_000));
  }));

test("keeps a thread parent's last read per channel and thread", () =>
  Effect.gen(function* () {
    const store = yield* SlackStore;
    const first = { channelId: "C1", threadTs: "100.000000" };
    const sameTsElsewhere = { channelId: "C2", threadTs: "100.000000" };
    assert.deepEqual(yield* store.threadLastReads([first, sameTsElsewhere]), new Map());
    assert.deepEqual(yield* store.threadLastReads([]), new Map());

    yield* store.setThreadLastRead(first, "101.000000");
    yield* store.setThreadLastRead(sameTsElsewhere, "50.000000");
    assert.deepEqual(
      yield* store.threadLastReads([first, sameTsElsewhere]),
      new Map([
        ["C1:100.000000", "101.000000"],
        ["C2:100.000000", "50.000000"],
      ]),
    );

    yield* store.setThreadLastRead(first, "102.000000");
    assert.deepEqual(
      yield* store.threadLastReads([first]),
      new Map([["C1:100.000000", "102.000000"]]),
    );
  }));

test("keeps a history sync per channel and per thread", () =>
  Effect.gen(function* () {
    const store = yield* SlackStore;
    const channel = { channelId: "C1", threadTs: null };
    const thread = { channelId: "C1", threadTs: "1700000000.000001" };
    assert.deepEqual(yield* store.historySync(channel), Option.none());

    yield* store.setHistorySync(channel, {
      syncedAt: 1,
      oldestTs: "1700000001.000001",
      complete: false,
      newestSyncedTs: "1700000005.000001",
    });
    yield* store.setHistorySync(thread, {
      syncedAt: 2,
      oldestTs: null,
      complete: true,
      newestSyncedTs: null,
    });
    assert.deepEqual(
      yield* store.historySync(channel),
      Option.some({
        syncedAt: 1,
        oldestTs: "1700000001.000001",
        complete: false,
        newestSyncedTs: "1700000005.000001",
      }),
    );
    assert.deepEqual(
      yield* store.historySync(thread),
      Option.some({ syncedAt: 2, oldestTs: null, complete: true, newestSyncedTs: null }),
    );
    assert.deepEqual(yield* store.historySync({ channelId: "C2", threadTs: null }), Option.none());

    yield* store.setHistorySync(channel, {
      syncedAt: 3,
      oldestTs: null,
      complete: true,
      newestSyncedTs: null,
    });
    assert.deepEqual(
      yield* store.historySync(channel),
      Option.some({ syncedAt: 3, oldestTs: null, complete: true, newestSyncedTs: null }),
    );

    yield* store.clearHistorySync(channel);
    assert.deepEqual(yield* store.historySync(channel), Option.none());
    assert.isTrue(Option.isSome(yield* store.historySync(thread)));
  }));

test("clears the copy when another account claims it and keeps it for the same account", () =>
  Effect.gen(function* () {
    const store = yield* SlackStore;
    const ada = { userId: "U1", teamId: "T1" };
    const fill = Effect.gen(function* () {
      yield* store.upsertPeople([person("U2")]);
      yield* store.upsertMessages([message({ ts: "1700000001.000001" })]);
      yield* store.setHistorySync(
        { channelId: "C1", threadTs: null },
        { syncedAt: 1, oldestTs: null, complete: true, newestSyncedTs: null },
      );
      yield* store.setThreadLastRead({ channelId: "C1", threadTs: "1700000001.000001" }, "1");
      yield* store.setDirectoryLoadedAt(5);
    });
    const held = Effect.gen(function* () {
      return {
        people: (yield* store.people(["U2"])).size,
        messages: (yield* store.messages({ channelId: "C1", threadTs: null, limit: 5 })).length,
        sync: Option.isSome(yield* store.historySync({ channelId: "C1", threadTs: null })),
        reads: (yield* store.threadLastReads([{ channelId: "C1", threadTs: "1700000001.000001" }]))
          .size,
        loadedAt: Option.isSome(yield* store.directoryLoadedAt),
      };
    });
    const everything = { people: 1, messages: 1, sync: true, reads: 1, loadedAt: true };
    const nothing = { people: 0, messages: 0, sync: false, reads: 0, loadedAt: false };

    yield* fill;
    assert.isFalse(yield* store.hasOwner);
    assert.isTrue(yield* store.claimOwner(ada));
    assert.isTrue(yield* store.hasOwner);
    assert.deepEqual(yield* held, { ...nothing, people: 1, loadedAt: true });

    yield* fill;
    assert.isFalse(yield* store.claimOwner(ada));
    assert.isFalse(yield* store.claimOwner({ userId: "U1", teamId: undefined }));
    assert.deepEqual(yield* held, everything);

    assert.isTrue(yield* store.claimOwner({ userId: "U9", teamId: "T1" }));
    assert.deepEqual(yield* held, nothing);

    yield* fill;
    assert.isTrue(yield* store.claimOwner({ userId: "U9", teamId: "T2" }));
    assert.deepEqual(yield* held, nothing);
  }));
