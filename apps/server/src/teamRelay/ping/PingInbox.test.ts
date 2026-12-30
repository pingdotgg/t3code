import type { PingInboxPatch } from "@t3tools/contracts/pingInbox";
import { expect, it } from "@effect/vitest";
import * as Fiber from "effect/Fiber";
import { presenceDraft } from "../presence.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  ALICE,
  ALICE_KEY,
  ALICE_LAPTOP,
  ALICE_LAPTOP_KEY,
  BOB,
  BOB_KEY,
  bobConnection,
  makeFakeRelay,
  memorySecrets,
  NOW,
  RELAY_URL,
} from "../../../testkit/TeamRelayFakeRelay.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TeamRelay from "../TeamRelay.ts";
import * as TeamRelayChat from "../TeamRelayChat.ts";
import { KIND, signEvent, type NostrEvent } from "../nostr.ts";
import * as PingState from "./PingState.ts";
import { bookmarkDraft, bookmarkRemoveDraft } from "./PingFilesBookmarks.ts";
import { make, notification, read } from "./PingInbox.ts";

const setup = Effect.fnUntraced(function* (enabled = true) {
  const relay = yield* makeFakeRelay({
    checkLevels: true,
    laptops: true,
    appData: true,
    presence: true,
  });
  const layer = PingState.layer.pipe(
    Layer.provideMerge(TeamRelayChat.layer),
    Layer.provide(TeamRelay.layer),
    Layer.provide(
      Layer.mergeAll(
        relay.http,
        relay.socket,
        ServerSettings.ServerSettingsService.layerTest({
          teamRelayUrl: RELAY_URL,
          pingFeatures: { activity: enabled, threads: enabled },
        }),
        memorySecrets(new Map([["team-relay-nostr-key", ALICE_KEY]])),
      ),
    ),
  );
  const services = yield* Layer.build(layer);
  return {
    relay,
    chat: Context.get(services, TeamRelayChat.TeamRelayChat),
    state: Context.get(services, PingState.PingState),
  };
});

// Drain the fake socket before advancing the batch timer and the projection afterwards.
const drainSocket = Effect.repeat(Effect.yieldNow, { times: 100 });
const flushInbox = Effect.gen(function* () {
  yield* drainSocket;
  yield* TestClock.adjust("2 seconds");
  yield* drainSocket;
});

it.effect("rejects disabled inbox reads before opening a relay connection", () =>
  Effect.gen(function* () {
    const { relay, chat, state } = yield* setup(false);
    expect((yield* Effect.flip(read(chat, state, { view: "activity" }))).reason).toBe("disabled");
    expect(
      (yield* Effect.flip(
        Stream.runHead(
          (yield* make(chat, state, Effect.succeed("test"))).changes({ view: "threads" }),
        ),
      )).reason,
    ).toBe("disabled");
    expect(relay.connectionAttempts()).toBe(0);
  }),
);

it.effect(
  "rebuilds from relay tags across keys, checks reaction targets and honors explicit choices",
  () =>
    Effect.gen(function* () {
      const { relay, chat, state } = yield* setup();
      const bob = yield* bobConnection(relay);
      const laptop = yield* bobConnection(relay, ALICE_LAPTOP_KEY);
      let at = NOW;
      const post = Effect.fnUntraced(function* (
        kind: number,
        content: string,
        tags: string[][] = [],
        mine = false,
        group = "general",
      ) {
        const event = signEvent(mine ? ALICE_LAPTOP_KEY : BOB_KEY, {
          kind,
          content,
          tags: [["h", group], ...tags],
          created_at: at++,
        });
        yield* (mine ? laptop : bob).publish(event);
        return event.id;
      });
      yield* post(KIND.groupCreate, "");
      const invite = yield* post(KIND.groupPutUser, "", [["p", ALICE]]);
      yield* post(KIND.groupCreate, "", [["p", ALICE]], false, "elsewhere");
      yield* post(KIND.groupPutUser, "", [["p", ALICE, "admin"]]);
      yield* post(KIND.groupPutUser, "", [["p", ALICE, "admin"]], false, "elsewhere");
      const root = yield* post(KIND.chat, "Mine", [], true);
      const tag = ["e", root, "", "root"];
      const reply = yield* post(KIND.chat, "Reply", [tag]);
      const reaction = yield* post(KIND.reaction, "!", [["e", root]]);
      yield* post(
        KIND.reaction,
        "!",
        [
          ["e", root],
          ["p", ALICE],
        ],
        true,
      );
      yield* post(KIND.reaction, "!", [
        ["e", reply],
        ["p", ALICE],
      ]);
      // Channel bookmarks travel as messages, and removing one as a reaction to it.
      const bookmark = bookmarkDraft({
        groupId: "general",
        id: "handbook",
        title: "Handbook",
        url: "https://example.com",
      });
      const bookmarkId = yield* post(bookmark.kind, bookmark.content, bookmark.tags.slice(1), true);
      const removal = bookmarkRemoveDraft({
        groupId: "general",
        targetEventId: bookmarkId,
        itemId: "handbook",
      });
      yield* post(removal.kind, removal.content, removal.tags.slice(1));
      yield* post(
        KIND.reaction,
        "!",
        [
          ["e", root],
          ["p", ALICE],
        ],
        false,
        "elsewhere",
      );
      yield* post(KIND.chat, "Laptop", [tag, ["p", ALICE]], true);
      const mention = yield* post(KIND.chat, "For me", [["p", ALICE_LAPTOP]]);
      const followup = yield* post(KIND.chat, "Follow-up", [["e", mention, "", "root"]]);
      const other = yield* post(KIND.chat, "Other");
      const activity = yield* read(chat, state, { view: "activity" });
      expect(activity.activity.map((e) => e.id)).toEqual([
        followup,
        mention,
        reaction,
        reply,
        invite,
      ]);
      expect(activity.activity.find((e) => e.id === reaction)?.text).toBe("Mine");
      const readThreads = read(chat, state, { view: "threads" });
      expect((yield* readThreads).threads.map((t) => t.id).sort()).toEqual([root, mention].sort());
      yield* state.update({
        doc: "threads",
        changes: [
          { id: "general:" + root, value: { follow: false } },
          { id: "general:" + other, value: { follow: true } },
        ],
      });
      yield* post(KIND.chat, "Another reply", [tag]);
      expect((yield* readThreads).threads.map((t) => t.id).sort()).toEqual([other, mention].sort());
      const incoming = (rootId: string, inThread: boolean) =>
        notification(chat, state, {
          _tag: "incoming",
          key: "g:general",
          inThread,
          message: {
            id: reply,
            author: BOB,
            rootId,
            edited: false,
            attachments: [],
            content: "Reply",
            createdAt: at,
          },
        });
      expect(yield* incoming(root, true)).toMatchObject({ inThread: false });
      expect(yield* incoming(other, false)).toMatchObject({ inThread: true });
      expect(yield* incoming(mention, false)).toMatchObject({ inThread: true });
    }),
);

it.effect("refreshes an open inbox on a new mention without a channel page", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW * 1000);
    const { relay, chat, state } = yield* setup();
    const bob = yield* bobConnection(relay);
    yield* bob.publish(
      signEvent(BOB_KEY, {
        kind: KIND.groupCreate,
        content: "",
        tags: [
          ["h", "general"],
          ["p", ALICE],
        ],
        created_at: NOW,
      }),
    );
    const windows = yield* Queue.unbounded<readonly string[]>();
    yield* (yield* make(chat, state, Effect.succeed("test"))).changes({ view: "activity" }).pipe(
      Stream.runForEach(({ activity }) =>
        Queue.offer(
          windows,
          activity.map((item) => item.id),
        ),
      ),
      Effect.forkScoped,
    );
    yield* flushInbox;
    expect(yield* Queue.clear(windows)).toEqual([[]]);
    const requested: unknown[] = [];
    relay.setRefuseQuery((filters) => {
      requested.push(...filters.map((f) => f.kinds));
      return null;
    });
    yield* bob.publish(
      signEvent(BOB_KEY, {
        kind: KIND.chat,
        content: "Unrelated",
        tags: [["h", "general"]],
        created_at: NOW + 1,
      }),
    );
    yield* flushInbox;
    expect.soft(requested).toEqual([]);
    const message = signEvent(BOB_KEY, {
      kind: KIND.chat,
      content: "Hi",
      tags: [
        ["h", "general"],
        ["p", ALICE],
      ],
      created_at: NOW + 1,
    });
    yield* bob.publish(message);
    yield* flushInbox;
    expect(yield* Queue.clear(windows)).toEqual([[message.id]]);
    expect(requested).not.toContainEqual([KIND.groupMembers]);
  }),
);

it.effect(
  "keeps a quiet thread after 100 posts and 100 replies elsewhere, including every saved follow",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW * 1000);
      const { relay, chat, state } = yield* setup();
      const bob = yield* bobConnection(relay);
      yield* bob.publish(
        signEvent(BOB_KEY, {
          kind: KIND.groupCreate,
          tags: [
            ["h", "general"],
            ["p", ALICE],
          ],
          content: "",
          created_at: NOW - 4000,
        }),
      );
      let at = NOW - 3000;
      const add = (text: string, root?: string, own = false) => {
        const event = signEvent(own ? ALICE_KEY : BOB_KEY, {
          kind: KIND.chat,
          content: text,
          created_at: at++,
          tags: [["h", "general"], ...(root ? [["e", root, "", "root"]] : [])],
        });
        relay.events.push(event);
        return event.id;
      };
      const quiet = add("quiet");
      add("joining", quiet, true);
      const saved = add("saved");
      yield* state.update({
        doc: "threads",
        changes: [{ id: "general:" + saved, value: { follow: true } }],
      });
      yield* TestClock.adjust("1 second");
      yield* state.update({
        doc: "threads",
        changes: Array.from({ length: 101 }, (_, i) => ({
          id: "general:" + i.toString(16).padStart(64, "0"),
          value: { follow: true },
        })),
      });
      for (let i = 0; i < 101; i++) add("post", undefined, true);
      const busy = add("busy", undefined, true);
      const answer = add("answer", quiet);
      for (let i = 0; i < 101; i++) add("reply", busy);
      const activity = yield* read(chat, state, { view: "activity" });
      expect.soft(activity.activity.some((a) => a.id === answer)).toBe(true);
      const { threads } = yield* read(chat, state, { view: "threads" });
      expect.soft(threads.map((t) => t.id)).toContain(saved);
      expect.soft(threads.find((t) => t.id === quiet)?.replies.map((r) => r.id)).toEqual([answer]);
      expect.soft(threads.find((t) => t.id === busy)?.replies.length).toBeLessThan(10);
      expect(threads.find((t) => t.id === busy)?.unreadCount).toBe(101);
    }),
);

it.effect("pages through a full relay response, keeps the last day and chunks root tags", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW * 1000);
    const { chat, state } = yield* setup();
    const person = yield* chat.personSession;
    const cutoff = NOW - 30 * 86400;
    const base = signEvent(ALICE_KEY, {
      kind: KIND.chat,
      created_at: cutoff,
      tags: [
        ["h", "general"],
        ["p", ALICE],
      ],
      content: "posted",
    });
    const posts = Array.from({ length: 5002 }, (_, index) => ({
      ...base,
      id: index.toString(16).padStart(64, "0"),
      created_at: cutoff + 5000 - index,
    }));
    const quiet = posts[5000]!;
    const answer = {
      ...base,
      pubkey: BOB,
      created_at: NOW,
      tags: [
        ["h", "general"],
        ["e", quiet.id, "", "root"],
      ],
    };
    const seen = new Set<string>();
    const connection: typeof person.connection = {
      ...person.connection,
      query: ([filter]) => {
        if (filter?.authors)
          return Effect.succeed(
            posts
              .filter(
                (p) =>
                  p.created_at >= Number(filter.since) &&
                  p.created_at <= Number(filter.until ?? NOW),
              )
              .slice(0, Number(filter.limit)),
          );
        const roots = filter?.["#e"];
        if (Array.isArray(roots)) {
          expect(roots.length).toBeLessThanOrEqual(500);
          for (const id of roots) seen.add(id);
          if (roots.includes(quiet.id)) return Effect.succeed([answer]);
        }
        return Effect.succeed([]);
      },
    };
    const session = {
      ...person,
      connection,
      membership: Effect.succeed({
        members: new Map([["general", base]]),
        shared: new Set<string>(),
      }),
    };
    const { threads } = yield* read({ personSession: Effect.succeed(session) }, state, {
      view: "threads",
    });
    expect(seen.size).toBe(5001);
    expect(threads.map((t) => t.id)).toEqual([quiet.id]);
    const hidden = {
      ...session,
      membership: Effect.succeed({
        members: new Map([["general", base]]),
        shared: new Set(["general"]),
      }),
    };
    expect(
      (yield* read({ personSession: Effect.succeed(hidden) }, state, { view: "threads" })).threads,
    ).toEqual([]);
  }),
);

it.effect("sends a page then just one new item and the evicted id for a busy inbox", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW * 1000);
    const { chat, state, relay } = yield* setup();
    const bob = yield* bobConnection(relay);
    yield* bob.publish(
      signEvent(BOB_KEY, {
        kind: KIND.groupCreate,
        content: "",
        tags: [
          ["h", "general"],
          ["p", ALICE],
        ],
        created_at: NOW - 5000,
      }),
    );
    const person = yield* chat.personSession;
    const base = signEvent(BOB_KEY, {
      kind: KIND.chat,
      content: "x".repeat(240),
      tags: [["h", "general"]],
      created_at: NOW,
    });
    const event = (i: number, tags: string[][]): NostrEvent => ({
      ...base,
      id: i.toString(16).padStart(64, "0"),
      created_at: NOW - 4000 + i,
      tags: [...base.tags, ...tags],
    });
    const posts = Array.from({ length: 1800 }, (_, i) => ({ ...event(i, []), pubkey: ALICE }));
    const mentions = Array.from({ length: 400 }, (_, i) => event(1800 + i, [["p", ALICE]]));
    const replies = Array.from({ length: 1500 }, (_, i) =>
      event(2200 + i, [["e", posts[i]!.id, "", "root"]]),
    );
    const connection: typeof person.connection = {
      ...person.connection,
      query: ([filter]) => {
        if (filter?.authors) return Effect.succeed(posts);
        if (filter?.["#p"]) return Effect.succeed(mentions);
        const ids = filter?.["#e"];
        if (
          Array.isArray(ids) &&
          Array.isArray(filter?.kinds) &&
          filter.kinds.includes(KIND.chat)
        ) {
          const roots = new Set(ids);
          return Effect.succeed(replies.filter((r) => roots.has(r.tags[1]![1]!)));
        }
        return Effect.succeed([]);
      },
    };
    const source = { ...chat, personSession: Effect.succeed({ ...person, connection }) };
    const activity = yield* Queue.unbounded<PingInboxPatch>();
    const threads = yield* Queue.unbounded<PingInboxPatch>();
    let counter = 0;
    const pages = yield* make(
      source,
      state,
      Effect.sync(() => String(++counter)),
    );
    for (const [view, queue] of [
      ["activity", activity],
      ["threads", threads],
    ] as const) {
      yield* pages.changes({ view }).pipe(
        Stream.runForEach((window) => Queue.offer(queue, window)),
        Effect.forkScoped,
      );
    }
    const filtered = yield* Queue.unbounded<PingInboxPatch>();
    yield* pages.changes({ view: "activity", filter: "mentions" }).pipe(
      Stream.take(1),
      Stream.runForEach((w) => Queue.offer(filtered, w)),
      Effect.forkScoped,
    );
    yield* flushInbox;
    const [first] = yield* Queue.clear(activity);
    const [initial] = yield* Queue.clear(threads);
    const [mentionsPage] = yield* Queue.clear(filtered);
    expect(mentionsPage?.activity.map((item) => item.id)).toEqual(
      mentions
        .slice(-50)
        .reverse()
        .map((item) => item.id),
    );
    expect((yield* Effect.flip(pages.older(mentionsPage!.subscriptionId))).reason).toBe("refused");
    expect.soft(first?.activity.length).toBe(50);
    expect.soft(initial?.threads.length).toBe(40);
    const mention = signEvent(BOB_KEY, {
      kind: KIND.chat,
      content: base.content,
      tags: [
        ["h", "general"],
        ["p", ALICE],
      ],
      created_at: NOW,
    });
    mentions.push(mention);
    yield* bob.publish(mention);
    yield* flushInbox;
    const [delta] = yield* Queue.clear(activity);
    expect.soft(delta?.activity.length).toBe(1);
    expect.soft(delta?.removed).toEqual([first!.activity[49]!.id]);
    const reply = signEvent(BOB_KEY, {
      kind: KIND.chat,
      content: base.content,
      tags: [
        ["h", "general"],
        ["e", posts[0]!.id, "", "root"],
      ],
      created_at: NOW + 1,
    });
    replies.push(reply);
    yield* bob.publish(reply);
    yield* flushInbox;
    const [next] = yield* Queue.clear(threads);
    expect.soft(next?.threads.length).toBe(1);
    const sizes = [first, delta, initial, next].map((value) =>
      Buffer.byteLength(JSON.stringify(value)),
    );
    expect(Math.max(...sizes)).toBeLessThan(65000);
    yield* pages.older(first!.subscriptionId);
    yield* pages.older(initial!.subscriptionId);
    yield* flushInbox;
    const older = yield* Queue.clear(activity);
    expect(older.at(-1)?.activity.length).toBe(50);
    expect(older.at(-1)?.removed).toEqual([]);
    expect((yield* Queue.clear(threads)).at(-1)?.threads.length).toBe(40);
  }),
);

it.effect("queues a reply received during the rebuild that discovers its new root", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW * 1000);
    const { chat, state, relay } = yield* setup();
    const bob = yield* bobConnection(relay);
    yield* bob.publish(
      signEvent(BOB_KEY, {
        kind: KIND.groupCreate,
        content: "",
        tags: [
          ["h", "general"],
          ["p", ALICE],
        ],
        created_at: NOW,
      }),
    );
    const person = yield* chat.personSession;
    const root = signEvent(BOB_KEY, {
      kind: KIND.chat,
      content: "For you",
      tags: [
        ["h", "general"],
        ["p", ALICE],
      ],
      created_at: NOW + 1,
    });
    const answer = signEvent(BOB_KEY, {
      kind: KIND.chat,
      content: "Also",
      tags: [
        ["h", "general"],
        ["e", root.id, "", "root"],
      ],
      created_at: NOW + 2,
    });
    let arrived = false;
    const connection: typeof person.connection = {
      ...person.connection,
      query: (filters) =>
        person.connection.query(filters).pipe(
          Effect.tap(() => {
            if (
              arrived ||
              !filters.some((f) => Array.isArray(f["#e"]) && f["#e"].includes(root.id))
            )
              return Effect.void;
            arrived = true;
            return bob
              .publish(answer)
              .pipe(Effect.andThen(Effect.repeat(Effect.yieldNow, { times: 50 })));
          }),
        ),
    };
    const windows = yield* Queue.unbounded<string>();
    yield* (yield* make(
      { ...chat, personSession: Effect.succeed({ ...person, connection }) },
      state,
      Effect.succeed("race"),
    ))
      .changes({ view: "activity" })
      .pipe(
        Stream.runForEach((w) =>
          Queue.offerAll(
            windows,
            w.activity.map((e) => e.id),
          ),
        ),
        Effect.forkScoped,
      );
    yield* flushInbox;
    yield* bob.publish(root);
    yield* flushInbox;
    yield* flushInbox;
    expect(arrived).toBe(true);
    expect(yield* Queue.clear(windows)).toContain(answer.id);
  }),
);

it.effect("recounts the full thread when a channel read clears the last three broadcasts", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW * 1000);
    const { chat, state, relay } = yield* setup();
    const bob = yield* bobConnection(relay);
    yield* bob.publish(
      signEvent(BOB_KEY, {
        kind: KIND.groupCreate,
        content: "",
        tags: [
          ["h", "general"],
          ["p", ALICE],
        ],
        created_at: NOW,
      }),
    );
    const root = signEvent(ALICE_KEY, {
      kind: KIND.chat,
      content: "thread",
      tags: [["h", "general"]],
      created_at: NOW,
    });
    const replies = Array.from({ length: 7 }, (_, i) =>
      signEvent(BOB_KEY, {
        kind: KIND.chat,
        content: String(i),
        tags: [
          ["h", "general"],
          ["e", root.id, "", "root"],
          ...(i >= 4 ? [["also", "channel"]] : []),
        ],
        created_at: NOW + i + 1,
      }),
    );
    relay.events.push(root, ...replies);
    const counts = yield* Queue.unbounded<number>();
    yield* (yield* make(chat, state, Effect.succeed("cursor"))).changes({ view: "threads" }).pipe(
      Stream.runForEach((w) =>
        Queue.offerAll(
          counts,
          w.threads.map((t) => t.unreadCount),
        ),
      ),
      Effect.forkScoped,
    );
    yield* flushInbox;
    expect(yield* Queue.clear(counts)).toEqual([7]);
    yield* chat.act({
      _tag: "setReadCursor",
      conversation: { _tag: "group", groupId: "general" },
      cursor: { at: NOW + 7, eventId: replies[6]!.id },
    });
    yield* flushInbox;
    yield* flushInbox;
    expect(yield* Queue.clear(counts)).toEqual([4]);
  }),
);

it.effect("ignores heartbeats and unrelated chat arriving during inbox reads", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW * 1000);
    const { chat, state, relay } = yield* setup();
    const bob = yield* bobConnection(relay);
    yield* bob.publish(
      signEvent(BOB_KEY, {
        kind: KIND.groupCreate,
        tags: [
          ["h", "general"],
          ["p", ALICE],
        ],
        content: "",
        created_at: NOW,
      }),
    );
    const person = yield* chat.personSession;
    let reads = 0;
    const connection: typeof person.connection = {
      ...person.connection,
      query: (filters) =>
        person.connection.query(filters).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              if (!filters[0]?.authors) return;
              const at = NOW + ++reads;
              yield* bob.publish(
                signEvent(BOB_KEY, { ...presenceDraft("online", at), created_at: at }),
              );
              yield* bob.publish(
                signEvent(BOB_KEY, {
                  kind: KIND.typing,
                  tags: [["h", "general"]],
                  content: "",
                  created_at: at,
                }),
              );
              for (let i = 0; i < 101; i++)
                yield* bob.publish(
                  signEvent(BOB_KEY, {
                    kind: KIND.chat,
                    tags: [["h", "general"]],
                    content: String(i),
                    created_at: at,
                  }),
                );
              yield* Effect.repeat(Effect.yieldNow, { times: 50 });
            }),
          ),
        ),
    };
    const pages = yield* make(
      { ...chat, personSession: Effect.succeed({ ...person, connection }) },
      state,
      Effect.succeed("busy"),
    );
    yield* pages.changes({ view: "activity" }).pipe(Stream.runDrain, Effect.forkScoped);
    yield* flushInbox;
    yield* flushInbox;
    yield* flushInbox;
    expect(reads).toBe(1);
  }),
);

it.effect("opens immediately and switches Activity filters without more relay requests", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW * 1000);
    const { chat, state, relay } = yield* setup();
    const bob = yield* bobConnection(relay);
    yield* bob.publish(
      signEvent(BOB_KEY, {
        kind: KIND.groupCreate,
        tags: [
          ["h", "general"],
          ["p", ALICE],
        ],
        content: "",
        created_at: NOW,
      }),
    );
    yield* bob.publish(
      signEvent(BOB_KEY, {
        kind: KIND.chat,
        tags: [
          ["h", "general"],
          ["p", ALICE],
        ],
        content: "mention",
        created_at: NOW,
      }),
    );
    let id = 0;
    const pages = yield* make(
      chat,
      state,
      Effect.sync(() => String(++id)),
    );
    const items = yield* Queue.unbounded<number>();
    const open = (filter: "all" | "mentions" | "reactions") =>
      pages.changes({ view: "activity", filter }).pipe(
        Stream.runForEach((w) => Queue.offer(items, w.activity.length)),
        Effect.forkScoped,
      );
    const first = yield* open("all");
    yield* drainSocket;
    expect.soft(yield* Queue.size(items)).toBe(1);
    yield* flushInbox;
    expect(yield* Queue.clear(items)).toEqual([1]);
    let requests = 0;
    relay.setRefuseQuery(() => {
      requests++;
      return null;
    });
    yield* Fiber.interrupt(first);
    yield* open("reactions");
    yield* drainSocket;
    yield* open("mentions");
    yield* drainSocket;
    expect.soft(yield* Queue.clear(items)).toEqual([0, 1]);
    yield* flushInbox;
    expect(requests).toBe(0);
  }),
);

it.effect("drops private items when an overview first reveals lost membership", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW * 1000);
    const { chat, state, relay } = yield* setup();
    const bob = yield* bobConnection(relay);
    yield* bob.publish(
      signEvent(BOB_KEY, {
        kind: KIND.groupCreate,
        tags: [["h", "private"], ["private"], ["p", ALICE]],
        content: "",
        created_at: NOW,
      }),
    );
    const mention = signEvent(BOB_KEY, {
      kind: KIND.chat,
      tags: [
        ["h", "private"],
        ["p", ALICE],
      ],
      content: "mention",
      created_at: NOW,
    });
    yield* bob.publish(mention);
    const items = yield* Queue.unbounded<PingInboxPatch>();
    const pages = yield* make(chat, state, Effect.succeed("private"));
    yield* pages.changes({ view: "activity" }).pipe(
      Stream.runForEach((w) => Queue.offer(items, w)),
      Effect.forkScoped,
    );
    yield* flushInbox;
    expect((yield* Queue.clear(items))[0]?.activity[0]?.id).toBe(mention.id);
    yield* bob.publish(
      signEvent(BOB_KEY, {
        kind: KIND.groupRemoveUser,
        tags: [
          ["h", "private"],
          ["p", ALICE],
        ],
        content: "",
        created_at: NOW + 1,
      }),
    );
    yield* chat.overview;
    yield* flushInbox;
    expect((yield* Queue.clear(items))[0]?.removed).toEqual([mention.id]);
  }),
);
