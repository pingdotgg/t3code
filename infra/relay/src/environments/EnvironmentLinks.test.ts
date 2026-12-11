import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { PgDialect } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import { makePgliteRelayDb } from "../persistence/pgliteTestDb.ts";
import { relayEnvironmentLinks, relayManagedEndpointAllocations } from "../persistence/schema.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";

describe("EnvironmentLinks", () => {
  it.effect("revokes only the active link owned by the requesting user", () => {
    const updateValues: Array<Record<string, unknown>> = [];
    const whereConditions: Array<unknown> = [];
    const fakeDb = {
      update: (table: unknown) => {
        expect(table).toBe(relayEnvironmentLinks);
        return {
          set: (values: Record<string, unknown>) => {
            updateValues.push(values);
            return {
              where: (condition: unknown) => {
                whereConditions.push(condition);
                return {
                  returning: () => {
                    return Effect.succeed([{ environmentId: "env-1" }]);
                  },
                };
              },
            };
          },
        };
      },
    } as unknown as RelayDb.RelayDb["Service"];

    return Effect.gen(function* () {
      const links = yield* EnvironmentLinks.EnvironmentLinks;
      const revoked = yield* links.revokeForUser({
        userId: "user-1",
        environmentId: "env-1",
      });

      expect(revoked).toBe(true);
      expect(updateValues).toHaveLength(1);
      expect(updateValues[0]?.revokedAt).toEqual(updateValues[0]?.updatedAt);
      expect(typeof updateValues[0]?.revokedAt).toBe("string");
      expect(whereConditions).toHaveLength(1);

      const dialect = new PgDialect();
      const query = dialect.sqlToQuery(whereConditions[0] as never);
      expect(query.sql).toContain('"relay_environment_links"."user_id" = $1');
      expect(query.sql).toContain('"relay_environment_links"."environment_id" = $2');
      expect(query.sql).toContain('"relay_environment_links"."revoked_at" is null');
      expect(query.params).toEqual(["user-1", "env-1"]);

      // A removal confirmed against one registration cannot revoke a later one.
      yield* links.revokeForUser({
        userId: "user-1",
        environmentId: "env-1",
        linkedAt: "2026-06-01T00:00:00.000Z",
      });
      const confirmed = dialect.sqlToQuery(whereConditions[1] as never);
      expect(confirmed.sql).toContain('"relay_environment_links"."created_at" = $3');
      expect(confirmed.params).toEqual(["user-1", "env-1", "2026-06-01T00:00:00.000Z"]);
    }).pipe(
      Effect.provide(
        EnvironmentLinks.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb))),
      ),
    );
  });

  it.effect(
    "a refresh never restores a revoked link; a new registration gets its own linkedAt",
    () =>
      Effect.gen(function* () {
        const { db, layer } = yield* makePgliteRelayDb;
        const relayDb = yield* Effect.service(RelayDb.RelayDb).pipe(Effect.provide(layer));
        // PGlite has one connection, so the upsert's transaction runs on it directly.
        const withTransaction = new Proxy(relayDb, {
          get: (target, key) =>
            key === "$client"
              ? { withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect }
              : Reflect.get(target, key),
        });
        const links = yield* Effect.service(EnvironmentLinks.EnvironmentLinks).pipe(
          Effect.provide(
            EnvironmentLinks.layer.pipe(
              Layer.provide(Layer.succeed(RelayDb.RelayDb, withTransaction)),
            ),
          ),
        );
        const linkAt = (iso: string, observedLinkedAt?: string) =>
          TestClock.setTime(Date.parse(iso)).pipe(
            Effect.andThen(
              links.upsert({
                userId: "user-1",
                request: {
                  proof: "proof",
                  notificationsEnabled: true,
                  liveActivitiesEnabled: true,
                  managedTunnelsEnabled: true,
                },
                proof: {
                  environmentId: "env-1",
                  environmentPublicKey: "key-1",
                  descriptor: { label: "Env 1" },
                } as unknown as Parameters<typeof links.upsert>[0]["proof"],
                endpoint: {
                  httpBaseUrl: "https://env-1.example.test",
                  wsBaseUrl: "wss://env-1.example.test",
                  providerKind: "cloudflare_tunnel",
                },
                observedLinkedAt,
              }),
            ),
            Effect.andThen(Effect.promise(() => db.select().from(relayEnvironmentLinks))),
            Effect.map((rows) => rows.map((row) => [row.createdAt, row.revokedAt])),
          );
        const revoke = Effect.promise(() =>
          db.update(relayEnvironmentLinks).set({ revokedAt: "2026-06-02T12:00:00.000Z" }),
        );

        const first = "2026-06-01T00:00:00.000Z";
        expect(yield* linkAt(first)).toEqual([[first, null]]);
        // A refresh of the still-active link keeps its linkedAt.
        expect(yield* linkAt("2026-06-02T00:00:00.000Z", first)).toEqual([[first, null]]);
        // A refresh that saves after the account removed the link it read is refused.
        yield* revoke;
        const refused = yield* Effect.flip(linkAt("2026-06-02T13:00:00.000Z", first));
        expect(refused).toBeInstanceOf(EnvironmentLinks.EnvironmentLinkUpsertPersistenceError);
        expect(
          yield* Effect.promise(() => db.select().from(relayEnvironmentLinks)).pipe(
            Effect.map((rows) => rows.map((row) => [row.createdAt, row.revokedAt])),
          ),
        ).toEqual([[first, "2026-06-02T12:00:00.000Z"]]);
        // A registration that read no active link, such as linking again, gets a new linkedAt.
        expect(yield* linkAt("2026-06-03T00:00:00.000Z")).toEqual([
          ["2026-06-03T00:00:00.000Z", null],
        ]);
      }),
  );

  it.effect(
    "prunes links revoked over 30 days ago unless their tunnel teardown is still owed",
    () =>
      Effect.gen(function* () {
        const now = Date.parse("2026-06-01T00:00:00.000Z");
        yield* TestClock.setTime(now);
        const daysAgo = (days: number) =>
          DateTime.formatIso(DateTime.makeUnsafe(now - days * 86_400_000));
        const { db, layer } = yield* makePgliteRelayDb;
        const link = (environmentId: string, revokedAt: string | null) => ({
          userId: "user-1",
          environmentId,
          environmentPublicKey: "key-1",
          endpointHttpBaseUrl: "https://environment.test",
          endpointWsBaseUrl: "wss://environment.test",
          endpointProviderKind: "cloudflare_tunnel",
          revokedAt,
          createdAt: daysAgo(90),
          updatedAt: revokedAt ?? daysAgo(90),
        });
        yield* Effect.promise(() =>
          db
            .insert(relayEnvironmentLinks)
            .values([
              link("old-revoked", daysAgo(31)),
              link("owed-teardown", daysAgo(31)),
              link("recently-revoked", daysAgo(29)),
              link("active", null),
            ]),
        );
        yield* Effect.promise(() =>
          db.insert(relayManagedEndpointAllocations).values({
            userId: "user-1",
            environmentId: "owed-teardown",
            hostname: "owed.example",
            tunnelName: "owed-tunnel",
            createdAt: daysAgo(90),
            updatedAt: daysAgo(40),
          }),
        );
        const links = yield* Effect.service(EnvironmentLinks.EnvironmentLinks).pipe(
          Effect.provide(EnvironmentLinks.layer.pipe(Layer.provide(layer))),
        );

        expect(yield* links.pruneRevoked).toBe(1);
        const remaining = yield* Effect.promise(() => db.select().from(relayEnvironmentLinks));
        expect(remaining.map((row) => row.environmentId).toSorted()).toEqual([
          "active",
          "owed-teardown",
          "recently-revoked",
        ]);
      }),
  );
});
