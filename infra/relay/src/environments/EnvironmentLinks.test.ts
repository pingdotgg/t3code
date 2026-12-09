import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import type { RelayEnvironmentLinkProofPayload } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { PgDialect } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import { makePgliteRelayDb } from "../persistence/pgliteTestDb.ts";
import { relayEnvironmentLinks, relayManagedEndpointAllocations } from "../persistence/schema.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";

const environmentId = EnvironmentId.make("env-1");
const proof = {
  iss: "t3-env:env-1",
  aud: "https://relay.example.test",
  sub: "env-1",
  jti: "proof",
  iat: 0,
  exp: 60,
  challenge: "challenge",
  descriptor: {
    environmentId,
    label: "Environment 1",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true },
  },
  environmentId,
  environmentPublicKey: "key-1",
  endpoint: {
    httpBaseUrl: "https://env-1.example.test/",
    wsBaseUrl: "wss://env-1.example.test/ws",
    providerKind: "cloudflare_tunnel",
  },
  origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
  scopes: ["managed_tunnels"],
} satisfies RelayEnvironmentLinkProofPayload;
const linkInput = (observedRegistrationId: string | null) => ({
  userId: "user-1",
  request: {
    proof: "signed-proof",
    notificationsEnabled: false,
    liveActivitiesEnabled: false,
    managedTunnelsEnabled: true,
  },
  proof,
  endpoint: proof.endpoint,
  observedRegistrationId,
});

describe("EnvironmentLinks", () => {
  it.effect(
    "keeps a registration across refreshes, replaces it on revival, and never revives on refresh",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-06-01T00:00:00.000Z"));
        const { db, layer } = yield* makePgliteRelayDb;
        const links = yield* Effect.service(EnvironmentLinks.EnvironmentLinks).pipe(
          Effect.provide(EnvironmentLinks.layer.pipe(Layer.provide(layer))),
        );
        const key = { userId: "user-1", environmentId };
        const allocationFor = (userId: string) =>
          Effect.promise(() =>
            db
              .insert(relayManagedEndpointAllocations)
              .values({
                userId,
                environmentId,
                hostname: `${userId}.example.test`,
                tunnelName: `${userId}-tunnel`,
                createdAt: "2026-06-01T00:00:00.000Z",
                updatedAt: "2026-06-01T00:00:00.000Z",
              })
              .returning(),
          ).pipe(Effect.map(([row]) => row!));
        // Another account holds the same proven environment until this account links it.
        yield* Effect.promise(() =>
          db.insert(relayEnvironmentLinks).values({
            userId: "user-2",
            environmentId,
            environmentPublicKey: proof.environmentPublicKey,
            endpointHttpBaseUrl: proof.endpoint.httpBaseUrl,
            endpointWsBaseUrl: proof.endpoint.wsBaseUrl,
            endpointProviderKind: "cloudflare_tunnel",
            createdAt: "2026-06-01T00:00:00.000Z",
            updatedAt: "2026-06-01T00:00:00.000Z",
          }),
        );
        const otherAllocation = yield* allocationFor("user-2");
        const allocation = yield* allocationFor("user-1");

        yield* links.upsert(linkInput(null));
        expect(
          yield* links.getRegistrationState({ userId: "user-2", environmentId }),
        ).toMatchObject({ cleanupAllocationId: otherAllocation.allocationId });
        const first = yield* links.getForUser(key);
        expect(first?.registrationId).toMatch(/^[0-9a-f-]{36}$/u);
        expect((yield* links.listForUser({ userId: "user-1" }))[0]?.registrationId).toBe(
          first?.registrationId,
        );

        yield* TestClock.adjust("1 hour");
        yield* links.upsert(linkInput(first!.registrationId));
        const refreshed = yield* links.getForUser(key);
        expect(refreshed?.registrationId).toBe(first?.registrationId);
        expect(refreshed?.linkedAt).toBe(first?.linkedAt);

        expect(
          yield* links.revokeForUser({ ...key, registrationId: "not-a-registration-id" }),
        ).toBe(false);
        expect(
          yield* links.revokeForUser({
            userId: "user-2",
            environmentId,
            registrationId: first!.registrationId,
          }),
        ).toBe(false);
        expect(yield* links.revokeForUser({ ...key, registrationId: first!.registrationId })).toBe(
          true,
        );
        const revoked = yield* links.getRegistrationState(key);
        expect(revoked).toMatchObject({
          registrationId: first?.registrationId,
          cleanupAllocationId: allocation.allocationId,
        });
        expect(revoked?.revokedAt).not.toBeNull();

        // A refresh that read the link before the removal committed must not bring it back.
        const fenced = yield* links.upsert(linkInput(first!.registrationId)).pipe(Effect.flip);
        expect(fenced._tag).toBe("EnvironmentLinkUpsertPersistenceError");
        expect(yield* links.getRegistrationState(key)).toEqual(revoked);

        yield* TestClock.adjust("1 hour");
        yield* links.upsert(linkInput(null));
        const revived = yield* links.getForUser(key);
        expect(revived?.registrationId).not.toBe(first?.registrationId);
        expect(revived?.linkedAt).not.toBe(first?.linkedAt);
        expect((yield* links.getRegistrationState(key))?.cleanupAllocationId).toBeNull();
        expect(yield* links.revokeForUser({ ...key, registrationId: first!.registrationId })).toBe(
          false,
        );
        expect((yield* links.getForUser(key))?.registrationId).toBe(revived?.registrationId);
      }),
  );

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
    }).pipe(
      Effect.provide(
        EnvironmentLinks.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb))),
      ),
    );
  });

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
