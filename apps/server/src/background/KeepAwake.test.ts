import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as KeepAwake from "./KeepAwake.ts";

describe("KeepAwake.holdWhileWanted", () => {
  it.effect("keeps one hold across a gap shorter than the grace and releases after it", () =>
    Effect.gen(function* () {
      const wanted = yield* Queue.unbounded<boolean>();
      const transitions = yield* Queue.unbounded<"held" | "released">();
      const hold = Effect.acquireRelease(Queue.offer(transitions, "held"), () =>
        Queue.offer(transitions, "released"),
      ).pipe(Effect.andThen(Effect.never), Effect.scoped);
      yield* KeepAwake.holdWhileWanted(Stream.fromQueue(wanted), hold, "60 seconds").pipe(
        Effect.forkScoped,
      );

      yield* Queue.offer(wanted, true);
      expect(yield* Queue.take(transitions)).toBe("held");

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(wanted, true);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.size(transitions)).toBe(0);

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.take(transitions)).toBe("released");
      expect(yield* Queue.size(transitions)).toBe(0);
    }),
  );
});

it.effect(
  "pull request watches keep the machine awake only while checks run on a live thread",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-09-01T00:00:00.000Z";
      const insertThread = (
        id: string,
        watch: object | undefined,
        options: { source?: string; archived?: boolean; deleted?: boolean } = {},
      ) =>
        sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${id}, 'project-1', ${id}, 'codex', 'full-access', 'default', ${at}, ${at},
            ${options.archived ? at : null}, ${options.deleted ? at : null},
            ${JSON.stringify({
              pullRequests: [
                {
                  host: "github.com",
                  repository: "acme/web",
                  number: 7,
                  source: options.source ?? "manual",
                  ...(watch === undefined ? {} : { watch }),
                },
              ],
            })}
          )
        `;

      yield* insertThread("unwatched", undefined);
      yield* insertThread("waiting-on-review", { checksPending: false });
      yield* insertThread("archived", { checksPending: true }, { archived: true });
      yield* insertThread("deleted", { checksPending: true }, { deleted: true });
      yield* insertThread("dismissed", { checksPending: true }, { source: "stack-dismissed" });
      yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES ('not-json', 'project-1', 'not-json', 'codex', 'full-access', 'default',
        ${at}, ${at}, 'not json')`;
      expect(yield* KeepAwake.hasActiveWork).toBe(false);

      yield* insertThread("checks-unread", {});
      expect(yield* KeepAwake.hasActiveWork).toBe(true);
      yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'checks-unread'`;

      yield* insertThread("checks-running", { checksPending: true });
      expect(yield* KeepAwake.hasActiveWork).toBe(true);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

describe("KeepAwake permanent inhibitor denial", () => {
  it("never lets systemd-inhibit prompt for a password", () => {
    expect(KeepAwake.inhibitorCommand("linux", 1, false, {})?.args).toContain("--no-ask-password");
  });

  it("classifies pre-grant logind/polkit denials as permanent only when not held", () => {
    expect(KeepAwake.isPermanentInhibitorDenial(1, "Failed to inhibit: Access denied", false)).toBe(
      true,
    );
    expect(
      KeepAwake.isPermanentInhibitorDenial(
        1,
        "Failed to inhibit: Interactive authentication required",
        false,
      ),
    ).toBe(true);
    expect(KeepAwake.isPermanentInhibitorDenial(1, "Failed to inhibit: Access denied", true)).toBe(
      false,
    );
    expect(KeepAwake.isPermanentInhibitorDenial(1, "bus disconnected", false)).toBe(false);
  });

  it.effect("does not retry or respawn after a permanent host denial", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const denied = yield* Ref.make(false);
      const holdOnce = Ref.update(attempts, (n) => n + 1).pipe(
        Effect.andThen(Effect.fail(new KeepAwake.KeepAwakeInhibitorDenied({ exitCode: 1 }))),
      );

      yield* KeepAwake.holdInhibitor(holdOnce, denied);
      yield* TestClock.adjust("20 minutes");
      expect(yield* Ref.get(attempts)).toBe(1);
      expect(yield* Ref.get(denied)).toBe(true);

      // Subsequent work cycles must not respawn once denied for this process.
      yield* KeepAwake.holdInhibitor(holdOnce, denied);
      expect(yield* Ref.get(attempts)).toBe(1);
    }),
  );

  it.effect("keeps retrying transient inhibitor exits with backoff", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const denied = yield* Ref.make(false);
      const holdOnce = Effect.gen(function* () {
        const next = yield* Ref.updateAndGet(attempts, (n) => n + 1);
        if (next === 1) {
          return yield* new KeepAwake.KeepAwakeInhibitorExited({
            exitCode: 1,
            stderr: "transient failure",
          });
        }
      });

      const fiber = yield* KeepAwake.holdInhibitor(holdOnce, denied).pipe(Effect.forkScoped);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.await(fiber);
      expect(yield* Ref.get(attempts)).toBe(2);
      expect(yield* Ref.get(denied)).toBe(false);
    }),
  );
});
