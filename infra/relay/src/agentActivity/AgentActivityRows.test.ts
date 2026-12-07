import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";

import { relayAgentActivityRows } from "../persistence/schema.ts";
import { agentActivityRowWriteConflict } from "./AgentActivityRows.ts";

const state = (phase: RelayAgentActivityState["phase"]) =>
  ({
    environmentId: "env",
    threadId: "thread",
    projectTitle: "Project",
    threadTitle: "Thread",
    modelTitle: "gpt-5.4",
    phase,
    headline: phase,
    updatedAt: "2026-12-07T12:00:00.000Z",
    deepLink: "/threads/env/thread",
  }) as RelayAgentActivityState;

describe("AgentActivityRows", () => {
  it.effect("rejects replayed publishes without a nonce table", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const pg = yield* Effect.acquireRelease(
        Effect.promise(() => PGlite.create()),
        (client) => Effect.promise(() => client.close()),
      );
      const migrationsDir = yield* path.fromFileUrl(
        new URL("../../migrations/postgres/", import.meta.url),
      );
      for (const name of (yield* fs.readDirectory(migrationsDir)).toSorted()) {
        const migration = yield* fs.readFileString(`${migrationsDir}${name}/migration.sql`);
        yield* Effect.promise(() => pg.exec(migration));
      }
      const db = drizzle({ client: pg });
      const write = (published: RelayAgentActivityState | null, proofIssuedAt: number) =>
        Effect.promise(() =>
          db
            .insert(relayAgentActivityRows)
            .values({
              environmentId: "env",
              environmentPublicKey: "key",
              threadId: "thread",
              stateJson: published ?? sql`'null'::jsonb`,
              updatedAt: published?.updatedAt ?? "2026-12-07T12:00:00.000Z",
              createdAt: "2026-12-07T12:00:00.000Z",
              lastProofIat: proofIssuedAt,
            })
            .onConflictDoUpdate(agentActivityRowWriteConflict)
            .returning({ threadId: relayAgentActivityRows.threadId }),
        ).pipe(Effect.map((rows) => rows.length > 0));

      expect(yield* write(state("running"), 100)).toBe(true);
      // Replaying the current publish, or republishing the same state, changes nothing.
      expect(yield* write(state("running"), 100)).toBe(false);
      expect(yield* write(state("running"), 120)).toBe(false);
      expect(yield* write(state("completed"), 130)).toBe(true);
      // A replayed older publish cannot roll the row back.
      expect(yield* write(state("running"), 100)).toBe(false);
      expect(yield* write(null, 140)).toBe(true);
      // Nor can it recreate a thread after its tombstone.
      expect(yield* write(state("completed"), 130)).toBe(false);
      expect(yield* write(state("running"), 150)).toBe(true);

      const rows = yield* Effect.promise(() => db.select().from(relayAgentActivityRows));
      expect(rows).toMatchObject([{ stateJson: { phase: "running" }, lastProofIat: 150 }]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
