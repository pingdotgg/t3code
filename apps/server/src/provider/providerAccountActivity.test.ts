import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { readProviderAccountActivity } from "./providerAccountActivity.ts";

it.effect("reports each account's latest started turn and leaves unused accounts out", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const providerThread = (id: string, instanceId: string | null) =>
      sql`INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, provider, provider_instance_id, status, updated_at, payload_json)
        VALUES (${id}, 'thread', 'claudeAgent', ${instanceId}, 'idle', '2026-01-01T00:00:00.000Z', '{}')`;
    const turn = (
      id: string,
      providerThreadId: string,
      ordinal: number,
      startedAt: string | null,
    ) =>
      sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, started_at, payload_json)
        VALUES (${id}, 'thread', ${providerThreadId}, 'node', ${ordinal}, 'completed', ${startedAt}, '{}')`;

    yield* providerThread("pt-personal-1", "claudeAgent");
    yield* providerThread("pt-personal-2", "claudeAgent");
    yield* providerThread("pt-work", "claude_work");
    yield* providerThread("pt-unused", "claude_unused");
    yield* turn("t1", "pt-personal-1", 1, "2026-03-01T10:00:00.000Z");
    yield* turn("t2", "pt-personal-2", 1, "2026-03-05T10:00:00.000Z");
    yield* turn("t3", "pt-work", 1, "2026-02-01T10:00:00.000Z");
    // A turn that never started does not count as use.
    yield* turn("t4", "pt-work", 2, null);
    yield* turn("t5", "pt-unused", 1, null);

    const { accounts } = yield* readProviderAccountActivity();
    expect(accounts.toSorted((a, b) => (a.lastUsedAt < b.lastUsedAt ? 1 : -1))).toEqual([
      { instanceId: "claudeAgent", lastUsedAt: "2026-03-05T10:00:00.000Z" },
      { instanceId: "claude_work", lastUsedAt: "2026-02-01T10:00:00.000Z" },
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
