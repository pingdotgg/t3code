import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as HookInboxStore from "./HookInboxStore.ts";

const BASE_URL = "https://env.example.test/";

const hook = (id: string, overrides: Partial<HookInboxStore.HeldHook> = {}) =>
  Effect.map(Clock.currentTimeMillis, (now): HookInboxStore.HeldHook => ({
    id,
    receivedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    method: "POST",
    rawHookId: "hook-1",
    hookKey: "hook-1",
    rawToken: "tok%2Fen",
    query: "a=1",
    headers: { "content-type": "application/json", "x-sig": "s" },
    body: new Uint8Array([0, 255, 10]),
    ...overrides,
  }));

const deliverer = (outcome: (hook: HookInboxStore.HeldHook) => HookInboxStore.DeliveryOutcome) => {
  const sent: Array<{ readonly baseUrl: string; readonly hook: HookInboxStore.HeldHook }> = [];
  const send = (baseUrl: string, held: HookInboxStore.HeldHook) =>
    Effect.sync(() => {
      sent.push({ baseUrl, hook: held });
      return outcome(held);
    });
  return { sent, send };
};

const withInbox = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  HookInboxStore.migrate.pipe(
    Effect.andThen(effect),
    Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

describe("HookInboxStore", () => {
  it.effect("delivers held requests oldest first, byte for byte", () =>
    withInbox(
      Effect.gen(function* () {
        const first = yield* hook("first");
        expect(yield* HookInboxStore.hold(first, BASE_URL)).not.toBeNull();
        yield* HookInboxStore.hold(yield* hook("second"), BASE_URL);
        const { sent, send } = deliverer(() => "delivered");
        expect(yield* HookInboxStore.deliverDue(send)).toBeNull();
        expect(sent.map((entry) => entry.hook.id)).toEqual(["first", "second"]);
        expect(sent[0]).toEqual({ baseUrl: BASE_URL, hook: first });
        expect(yield* HookInboxStore.deliverDue(send)).toBeNull();
        expect(sent).toHaveLength(2);
      }),
    ),
  );

  it.effect("keeps a request the environment did not take and backs off", () =>
    withInbox(
      Effect.gen(function* () {
        yield* HookInboxStore.hold(yield* hook("first"), BASE_URL);
        yield* HookInboxStore.hold(yield* hook("second"), BASE_URL);
        const offline = deliverer(() => "unreachable");
        const now = yield* Clock.currentTimeMillis;
        expect(yield* HookInboxStore.deliverDue(offline.send)).toBe(now + 10_000);
        expect(offline.sent.map((entry) => entry.hook.id)).toEqual(["first"]);
        expect(yield* HookInboxStore.deliverDue(offline.send)).toBe(now + 10_000);

        const online = deliverer(() => "delivered");
        expect(yield* HookInboxStore.deliverDue(online.send)).toBeNull();
        expect(online.sent.map((entry) => entry.hook.id)).toEqual(["first", "second"]);
      }),
    ),
  );

  it.effect("lets other hooks through while one hook's environment is busy", () =>
    withInbox(
      Effect.gen(function* () {
        const stuck = { rawHookId: "stuck", hookKey: "stuck" };
        yield* HookInboxStore.hold(yield* hook("stuck-1", stuck), BASE_URL);
        yield* HookInboxStore.hold(yield* hook("other-1"), BASE_URL);
        yield* HookInboxStore.hold(yield* hook("stuck-2", stuck), BASE_URL);
        const busy = deliverer((held) => (held.hookKey === "stuck" ? "busy" : "delivered"));
        const now = yield* Clock.currentTimeMillis;
        expect(yield* HookInboxStore.deliverDue(busy.send)).toBe(now);
        expect(busy.sent.map((entry) => entry.hook.id)).toEqual(["stuck-1", "other-1"]);
        expect(yield* HookInboxStore.deliverDue(busy.send)).toBe(now + 30_000);

        const drained = deliverer(() => "delivered");
        expect(yield* HookInboxStore.deliverDue(drained.send)).toBeNull();
        expect(drained.sent.map((entry) => entry.hook.id)).toEqual(["stuck-1", "stuck-2"]);
      }),
    ),
  );

  it.effect("clearing through a time keeps requests received after it", () =>
    withInbox(
      Effect.gen(function* () {
        const removed = yield* hook("removed-registration");
        yield* HookInboxStore.hold(removed, BASE_URL);
        yield* TestClock.adjust("1 second");
        yield* HookInboxStore.hold(yield* hook("later-registration"), BASE_URL);
        yield* HookInboxStore.clearThrough(removed.receivedAt);
        const { sent, send } = deliverer(() => "delivered");
        yield* HookInboxStore.deliverDue(send);
        expect(sent.map((entry) => entry.hook.id)).toEqual(["later-registration"]);
      }),
    ),
  );

  it.effect("refuses a request received before a clear even when it arrives after it", () =>
    withInbox(
      Effect.gen(function* () {
        const late = yield* hook("received-before-removal");
        yield* TestClock.adjust("1 second");
        const alsoLate = yield* hook("also-received-before-removal");
        yield* TestClock.adjust("1 second");
        const removedAt = (yield* hook("clock")).receivedAt;
        yield* TestClock.adjust("1 second");
        const newer = yield* hook("received-after-removal");
        // An older clear arriving last must not lower the cutoff.
        yield* HookInboxStore.clearThrough(removedAt);
        yield* HookInboxStore.clearThrough(late.receivedAt);
        expect(yield* HookInboxStore.hold(late, BASE_URL)).toBeNull();
        expect(yield* HookInboxStore.hold(alsoLate, BASE_URL)).toBeNull();
        expect(yield* HookInboxStore.hold(newer, BASE_URL)).not.toBeNull();

        // A full clear still drops everything and keeps the cutoff.
        yield* HookInboxStore.clear;
        expect(yield* HookInboxStore.hold(late, BASE_URL)).toBeNull();
        yield* TestClock.adjust("1 second");
        yield* HookInboxStore.hold(yield* hook("after-removal"), BASE_URL);
        const { sent, send } = deliverer(() => "delivered");
        expect(yield* HookInboxStore.deliverDue(send)).toBeNull();
        expect(sent.map((entry) => entry.hook.id)).toEqual(["after-removal"]);
        expect(yield* HookInboxStore.hold(newer, BASE_URL)).not.toBeNull();
      }),
    ),
  );

  it.effect("never sends a request at or before the cutoff that a failed clear left behind", () =>
    withInbox(
      Effect.gen(function* () {
        const removed = yield* hook("removed-registration");
        yield* HookInboxStore.hold(removed, BASE_URL);
        // The cutoff write landed but the delete did not.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO held_hooks_cutoff (id, received_through) VALUES (1, ${removed.receivedAt})`;
        yield* TestClock.adjust("1 second");
        yield* HookInboxStore.hold(yield* hook("later-registration"), BASE_URL);
        const { sent, send } = deliverer(() => "delivered");
        expect(yield* HookInboxStore.deliverDue(send)).toBeNull();
        expect(sent.map((entry) => entry.hook.id)).toEqual(["later-registration"]);
        expect(yield* sql`SELECT id FROM held_hooks`).toEqual([]);
      }),
    ),
  );

  it.effect("stops a run when a cutoff lands mid-send, even if the clear's delete failed", () =>
    withInbox(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const a = yield* hook("a");
        yield* HookInboxStore.hold(a, BASE_URL);
        yield* TestClock.adjust("1 second");
        const b = yield* hook("b");
        yield* HookInboxStore.hold(b, BASE_URL);
        yield* TestClock.adjust("1 second");
        yield* HookInboxStore.hold(yield* hook("c"), BASE_URL);
        const now = yield* Clock.currentTimeMillis;
        const sent: Array<string> = [];
        // While A is in flight the cutoff covering A and B commits, and its delete fails.
        const send = (_baseUrl: string, held: HookInboxStore.HeldHook) =>
          Effect.gen(function* () {
            sent.push(held.id);
            if (held.id === "a") {
              yield* sql`INSERT INTO held_hooks_cutoff (id, received_through) VALUES (1, ${b.receivedAt})`;
            }
            return "delivered" as const;
          }).pipe(Effect.orDie);
        expect(yield* HookInboxStore.deliverDue(send)).toBe(now);
        expect(sent).toEqual(["a"]);
        expect(yield* HookInboxStore.deliverDue(send)).toBeNull();
        expect(sent).toEqual(["a", "c"]);
        expect(yield* sql`SELECT id FROM held_hooks`).toEqual([]);
      }),
    ),
  );

  it.effect("migrates an inbox created before the cutoff existed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE held_hooks (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          received_at TEXT NOT NULL,
          method TEXT NOT NULL,
          raw_hook_id TEXT NOT NULL,
          raw_token TEXT NOT NULL,
          hook_key TEXT NOT NULL,
          query TEXT NOT NULL,
          headers TEXT NOT NULL,
          body BLOB NOT NULL
        )
      `;
      yield* sql`
        CREATE TABLE held_hooks_target (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          base_url TEXT NOT NULL,
          failures INTEGER NOT NULL DEFAULT 0
        )
      `;
      yield* sql`
        INSERT INTO held_hooks
          (id, received_at, method, raw_hook_id, raw_token, hook_key, query, headers, body)
        VALUES ('held-before-upgrade', '2026-01-01T00:00:00.000Z', 'POST', 'h', 't', 'h', '', '{}', x'')
      `;
      yield* sql`INSERT INTO held_hooks_target (id, base_url) VALUES (1, ${BASE_URL})`;
      yield* HookInboxStore.migrate;
      yield* HookInboxStore.migrate;
      yield* HookInboxStore.hold(yield* hook("held-after-upgrade"), BASE_URL);
      const { sent, send } = deliverer(() => "delivered");
      yield* HookInboxStore.deliverDue(send);
      expect(sent.map((entry) => entry.hook.id)).toEqual([
        "held-before-upgrade",
        "held-after-upgrade",
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("schedules the next run when a bounded clear drops the request being sent", () =>
    withInbox(
      Effect.gen(function* () {
        const removed = yield* hook("removed-registration");
        yield* HookInboxStore.hold(removed, BASE_URL);
        yield* TestClock.adjust("1 second");
        yield* HookInboxStore.hold(yield* hook("later-registration"), BASE_URL);
        const now = yield* Clock.currentTimeMillis;
        const clearing = (_baseUrl: string, held: HookInboxStore.HeldHook) =>
          HookInboxStore.clearThrough(removed.receivedAt).pipe(
            Effect.orDie,
            Effect.as(held.id === removed.id ? ("unreachable" as const) : ("delivered" as const)),
          );
        expect(yield* HookInboxStore.deliverDue(clearing)).toBe(now);
        const { sent, send } = deliverer(() => "delivered");
        expect(yield* HookInboxStore.deliverDue(send)).toBeNull();
        expect(sent.map((entry) => entry.hook.id)).toEqual(["later-registration"]);
      }),
    ),
  );

  it.effect("refuses requests past the per-hook cap", () =>
    withInbox(
      Effect.gen(function* () {
        for (let index = 0; index < HookInboxStore.HOOK_INBOX_MAX_PER_HOOK; index++) {
          expect(yield* HookInboxStore.hold(yield* hook(`a-${index}`), BASE_URL)).not.toBeNull();
        }
        expect(yield* HookInboxStore.hold(yield* hook("one-too-many"), BASE_URL)).toBeNull();
        const other = yield* hook("other", { rawHookId: "hook-2", hookKey: "hook-2" });
        expect(yield* HookInboxStore.hold(other, BASE_URL)).not.toBeNull();
      }),
    ),
  );
});
