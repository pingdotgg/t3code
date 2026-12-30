import { remindDue } from "./PingLater.ts";
import { expect, it } from "@effect/vitest";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  ALICE,
  ALICE_KEY,
  BOB,
  bobConnection,
  makeFakeRelay,
  memorySecrets,
  NOW,
  RELAY_URL,
} from "../../../testkit/TeamRelayFakeRelay.ts";
import { openPingStore } from "./pingStore.ts";
import { checkSchedule, sendDue } from "./PingScheduled.ts";

it.effect(
  "persists the claim before publishing and retries exactly that event after a lost receipt and restart",
  () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRelay({ checkLevels: true });
      const connection = yield* bobConnection(fake, ALICE_KEY);
      const open = openPingStore({
        url: RELAY_URL,
        me: ALICE,
        personId: "alice",
        publishChange: () => Effect.void,
      }).pipe(
        Effect.provide(memorySecrets(new Map())),
        Effect.map((store) => store!),
      );
      const store = yield* open;
      const sendAt = NOW * 1000;
      yield* TestClock.setTime(sendAt);
      const id = "test";
      const value = {
        groupId: "general",
        state: "pending",
        content: "hello",
        attachments: [],
        hostKey: ALICE,
        sendAt,
      } as const;
      yield* store.update({ doc: "scheduled", changes: [{ id, value, expectedUpdatedAt: null }] });
      const published: string[] = [];
      const person: Parameters<typeof sendDue>[1] = {
        me: ALICE,
        secretKey: ALICE_KEY,
        connection: {
          ...connection,
          publish: (event) =>
            Effect.gen(function* () {
              const saved = (yield* open).entries("scheduled").get(id)!;
              expect(saved.value).toMatchObject({ eventId: event.id, state: "pending" });
              expect(
                checkSchedule(store, {
                  doc: "scheduled",
                  changes: [{ id, value: null, expectedUpdatedAt: saved.updatedAt }],
                })?.reason,
              ).toBe("conflict");
              published.push(event.id);
              if (published.length === 1)
                return yield* new TeamRelayError({
                  reason: "unreachable",
                  detail: "Lost acknowledgement",
                });
            }),
        },
      };
      expect((yield* Effect.flip(sendDue(store, person, true))).reason).toBe("unreachable");
      yield* TestClock.adjust("2 minutes");
      const restarted = yield* open;
      yield* sendDue(restarted, person, true);
      yield* sendDue(restarted, person, true);
      expect(published).toEqual([published[0], published[0]]);
      expect(restarted.entries("scheduled").get(id)?.updatedAt).toBe(sendAt + 120000);
      expect(restarted.entries("scheduled").get(id)?.value).toMatchObject({
        eventId: published[0],
        state: "sent",
      });
    }),
);

const openStore = openPingStore({
  url: RELAY_URL,
  me: ALICE,
  personId: "alice",
  publishChange: () => Effect.void,
}).pipe(Effect.map((store) => store!));

const post = {
  groupId: "general",
  state: "pending",
  content: "ok",
  attachments: [],
  hostKey: ALICE,
  sendAt: NOW * 1000,
} as const;

it.effect("reserves space for a claim, isolates an old full bucket and prunes sent history", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(post.sendAt);
    const store = yield* openStore;
    const big = { ...post, content: "x".repeat(65280) };
    const accepted = yield* Effect.exit(
      store.update({
        doc: "scheduled",
        changes: [{ id: "full", value: big, expectedUpdatedAt: null }],
      }),
    );
    expect.soft(accepted._tag).toBe("Failure");
    yield* store.merge("scheduled", 0, {
      sent: null,
      entries: [["full", { value: big, updatedAt: post.sendAt }]],
    });
    yield* store.update({
      doc: "scheduled",
      changes: [{ id: "other", value: post, expectedUpdatedAt: null }],
    });
    const connection = yield* bobConnection(yield* makeFakeRelay({ checkLevels: true }), ALICE_KEY);
    const sender = {
      me: ALICE,
      secretKey: ALICE_KEY,
      connection: { ...connection, publish: () => Effect.void },
    };
    yield* sendDue(store, sender, true);
    const rows = store.entries("scheduled");
    expect(rows.get("full")?.value).toMatchObject({ state: "failed", error: expect.any(String) });
    expect(rows.get("other")?.value).toMatchObject({ state: "sent" });
    expect(
      checkSchedule(store, {
        doc: "scheduled",
        changes: [{ id: "other", value: null, expectedUpdatedAt: rows.get("other")!.updatedAt }],
      }),
    ).toBeUndefined();
    yield* TestClock.adjust("31 days");
    yield* sendDue(store, sender, true);
    expect(store.entries("scheduled").get("other")?.value).toBeNull();
  }).pipe(Effect.provide(memorySecrets(new Map()))),
);

it.effect("retries temporary publish rejections with the same signed event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(post.sendAt);
    const fake = yield* makeFakeRelay({ checkLevels: true });
    const sent: string[] = [];
    const errors = ["error: failed to store", "rate-limited: slow down"];
    fake.setRefuseChat((event) => {
      sent.push(event.id);
      return errors.shift() ?? null;
    });
    const store = yield* openStore;
    const sender = {
      me: ALICE,
      secretKey: ALICE_KEY,
      connection: yield* bobConnection(fake, ALICE_KEY),
    };
    yield* store.update({
      doc: "scheduled",
      changes: [{ id: "later", value: post, expectedUpdatedAt: null }],
    });
    for (let i = 0; i < 3; i++) {
      yield* sendDue(store, sender, true).pipe(Effect.ignore);
      yield* TestClock.adjust("2 seconds");
    }
    expect(sent).toEqual([sent[0], sent[0], sent[0]]);
  }).pipe(Effect.provide(memorySecrets(new Map()))),
);

it.effect("an old full Later bucket cannot delay another reminder", () =>
  Effect.gen(function* () {
    const now = post.sendAt;
    yield* TestClock.setTime(now);
    const store = yield* openStore;
    const value = { state: "in_progress", createdAt: now, remindAt: now } as const;
    yield* store.merge("later", 0, {
      sent: null,
      entries: [
        ["full", { value: { ...value, text: "a".repeat(65400) }, updatedAt: now }],
        ["other", { value, updatedAt: now }],
      ],
    });
    yield* remindDue(store).pipe(Effect.ignore);
    expect(store.entries("later").get("other")?.value).toMatchObject({ notifiedBy: ALICE });
  }).pipe(Effect.provide(memorySecrets(new Map()))),
);

it.effect(
  "holds an open edit past delivery and only allows removal after a sending key is unlinked",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(post.sendAt);
      const store = yield* openStore;
      const connection = yield* bobConnection(
        yield* makeFakeRelay({ checkLevels: true }),
        ALICE_KEY,
      );
      const sender = {
        me: ALICE,
        secretKey: ALICE_KEY,
        connection: { ...connection, publish: () => Effect.void },
      };
      yield* store.saveKeys([ALICE, BOB]);
      yield* store.update({
        doc: "scheduled",
        changes: [
          {
            id: "editing",
            value: { ...post, holdUntil: post.sendAt + 120000 },
            expectedUpdatedAt: null,
          },
          { id: "away", value: { ...post, hostKey: BOB }, expectedUpdatedAt: null },
        ],
      });
      yield* TestClock.adjust("1 minute");
      yield* sendDue(store, sender, true);
      expect(store.entries("scheduled").get("editing")!.value).toMatchObject({
        state: "pending",
        holdUntil: post.sendAt + 120000,
      });
      yield* TestClock.adjust("1 minute");
      yield* sendDue(store, sender, true);
      expect(store.entries("scheduled").get("editing")!.value).toMatchObject({
        state: "sent",
        content: "ok",
      });
      const removal = {
        doc: "scheduled",
        changes: [{ id: "away", value: null, expectedUpdatedAt: post.sendAt }],
      } as const;
      expect(checkSchedule(store, removal)?.reason).toBe("conflict");
      yield* store.saveKeys([ALICE]);
      expect(checkSchedule(store, removal)).toBeUndefined();
    }).pipe(Effect.provide(memorySecrets(new Map()))),
);

it.effect(
  "a rejected post backs off independently, allows cancellation, then fails after an hour",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(post.sendAt);
      const fake = yield* makeFakeRelay({ checkLevels: true });
      const ids: string[] = [];
      fake.setRefuseChat((event) => {
        ids.push(event.id);
        return "error: disk is full";
      });
      const store = yield* openStore;
      const person = {
        me: ALICE,
        secretKey: ALICE_KEY,
        connection: yield* bobConnection(fake, ALICE_KEY),
      };
      yield* store.update({
        doc: "scheduled",
        changes: [{ id: "reject", value: post, expectedUpdatedAt: null }],
      });
      const next = yield* sendDue(store, person, true);
      expect(next).toBeGreaterThan(post.sendAt);
      const row = store.entries("scheduled").get("reject")!;
      expect(
        checkSchedule(store, {
          doc: "scheduled",
          changes: [{ id: "reject", value: null, expectedUpdatedAt: row.updatedAt }],
        }),
      ).toBeUndefined();
      yield* sendDue(store, person, true);
      expect(ids).toHaveLength(1);
      yield* TestClock.adjust("1 hour");
      yield* sendDue(store, person, true);
      expect(store.entries("scheduled").get("reject")!.value).toMatchObject({
        state: "failed",
        error: expect.stringContaining("disk is full"),
      });
    }).pipe(Effect.provide(memorySecrets(new Map()))),
);

it.effect("matches only an exact lost acknowledgement before accepting a newer draft", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const id = "g:general";
    const first = { text: "hello", attachments: [], updatedAt: 1 };
    const second = { ...first, text: "hello world", updatedAt: 2 };
    yield* store.update({
      doc: "drafts",
      changes: [{ id, value: first, expectedUpdatedAt: null }],
    });
    const retry = {
      doc: "drafts",
      changes: [{ id, value: second, expectedUpdatedAt: null, previousDraft: first }],
    } as const;
    yield* store.update(retry);
    expect(store.entries("drafts").get(id)?.value).toEqual(second);
    expect(
      (yield* Effect.flip(
        store.update({ ...retry, changes: [{ ...retry.changes[0], value: first }] }),
      )).reason,
    ).toBe("conflict");
  }).pipe(Effect.provide(memorySecrets(new Map()))),
);
