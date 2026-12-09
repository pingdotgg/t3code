import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { makePgliteRelayDb } from "../persistence/pgliteTestDb.ts";
import { relayAgentActivityRows, relayEnvironmentLinks } from "../persistence/schema.ts";
import * as AgentActivityRows from "./AgentActivityRows.ts";

describe("AgentActivityRows", () => {
  it.effect("prunes finished rows after 30 minutes and any row the read side has expired", () =>
    Effect.gen(function* () {
      const now = Date.parse("2026-06-01T00:00:00.000Z");
      yield* TestClock.setTime(now);
      const minutesAgo = (minutes: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(now - minutes * 60_000));
      const { db, layer } = yield* makePgliteRelayDb;
      const row = (
        threadId: string,
        phase: RelayAgentActivityState["phase"],
        updatedAt: string,
      ) => ({
        environmentId: "env-1",
        environmentPublicKey: "key-1",
        threadId,
        stateJson: { phase, updatedAt } as RelayAgentActivityState,
        updatedAt,
        createdAt: updatedAt,
      });
      yield* Effect.promise(() =>
        db
          .insert(relayAgentActivityRows)
          .values([
            row("old-completed", "completed", minutesAgo(31)),
            row("recent-completed", "completed", minutesAgo(29)),
            row("abandoned-running", "running", minutesAgo(24 * 60 + 1)),
            row("waiting", "waiting_for_input", minutesAgo(24 * 60 - 1)),
          ]),
      );
      const rows = yield* Effect.service(AgentActivityRows.AgentActivityRows).pipe(
        Effect.provide(AgentActivityRows.layer.pipe(Layer.provide(layer))),
      );

      yield* rows.prune;
      const remaining = yield* Effect.promise(() => db.select().from(relayAgentActivityRows));
      expect(remaining.map((remainingRow) => remainingRow.threadId).toSorted()).toEqual([
        "recent-completed",
        "waiting",
      ]);
    }),
  );
  it.effect(
    "retries pending widget changes and prunes retained rows only after the last link is revoked",
    () =>
      Effect.gen(function* () {
        const { db, layer } = yield* makePgliteRelayDb;
        yield* TestClock.setTime(Date.parse("2026-06-01T00:00:00.000Z"));
        const state: RelayAgentActivityState = {
          environmentId: EnvironmentId.make("env"),
          threadId: ThreadId.make("thread"),
          projectTitle: "Project",
          threadTitle: "Thread",
          modelTitle: "Model",
          phase: "running",
          headline: "Working",
          updatedAt: "1970-01-01T00:00:00.000Z",
          deepLink: "/threads/env/thread",
        };
        yield* Effect.gen(function* () {
          const rows = yield* AgentActivityRows.AgentActivityRows;
          const input = { environmentPublicKey: "key", state };
          expect(yield* rows.upsert(input)).toBe(true);
          expect(yield* rows.upsert(input)).toBe(true);
          yield* rows.acknowledgeDelivery(input);
          expect(yield* rows.upsert(input)).toBe(false);
          expect(
            yield* rows.upsert({
              ...input,
              state: { ...state, phase: "completed", headline: "Done", retained: true },
            }),
          ).toBe(true);
          yield* rows.acknowledgeDelivery(input);
          const terminal = {
            ...input,
            state: { ...state, headline: "Done", phase: "completed" as const, retained: true },
          };
          expect(yield* rows.upsert(terminal)).toBe(true);
          yield* rows.acknowledgeDelivery(terminal);
          expect(yield* rows.upsert(terminal)).toBe(false);
          yield* Effect.promise(() =>
            db.insert(relayEnvironmentLinks).values({
              userId: "user",
              environmentId: "env",
              environmentPublicKey: "key",
              environmentLabel: "Laptop",
              endpointHttpBaseUrl: "https://test",
              endpointWsBaseUrl: "wss://test",
              endpointProviderKind: "custom",
              createdAt: state.updatedAt,
              updatedAt: state.updatedAt,
            }),
          );
          yield* Effect.promise(() =>
            db.insert(relayEnvironmentLinks).values({
              userId: "other-user",
              environmentId: "env",
              environmentPublicKey: "key",
              endpointHttpBaseUrl: "https://test",
              endpointWsBaseUrl: "wss://test",
              endpointProviderKind: "direct",
              createdAt: state.updatedAt,
              updatedAt: state.updatedAt,
            }),
          );
          yield* rows.prune;
          expect(
            yield* Effect.promise(() => db.select().from(relayAgentActivityRows)),
          ).toHaveLength(1);
          yield* Effect.promise(() =>
            db
              .update(relayEnvironmentLinks)
              .set({ revokedAt: "2026-01-01T00:00:00Z" })
              .where(eq(relayEnvironmentLinks.userId, "user")),
          );
          yield* rows.prune;
          expect(
            yield* Effect.promise(() => db.select().from(relayAgentActivityRows)),
          ).toHaveLength(1);
          yield* Effect.promise(() =>
            db
              .update(relayEnvironmentLinks)
              .set({ revokedAt: "2026-01-01T00:00:00Z" })
              .where(eq(relayEnvironmentLinks.userId, "other-user")),
          );
          yield* rows.prune;
          expect(
            yield* Effect.promise(() => db.select().from(relayAgentActivityRows)),
          ).toHaveLength(0);
        }).pipe(Effect.provide(AgentActivityRows.layer.pipe(Layer.provide(layer))));
      }),
  );
});
