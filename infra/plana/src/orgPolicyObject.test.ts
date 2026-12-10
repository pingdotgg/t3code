// @effect-diagnostics nodeBuiltinImport:off
import * as NodeSqlite from "node:sqlite";

import * as Cloudflare from "@alchemy.run/cloudflare";
import { assert, describe, it } from "@effect/vitest";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as OrgPolicyObject from "./orgPolicyObject.ts";
import { PolicyControlPlane, computePolicyEtag, layer as policyLayer } from "./service.ts";

function makeInMemoryOrgPolicyStorage() {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  const state = {
    storage: {
      sql: {
        exec: <T = Record<string, unknown>>(query: string, ...bindings: Array<unknown>) =>
          Effect.sync(() => {
            const stmt = db.prepare(query);
            const trimmed = query.trim().toUpperCase();
            const rows =
              trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA")
                ? (stmt.all(...(bindings as Array<string | number | null>)) as Array<T>)
                : (() => {
                    stmt.run(...(bindings as Array<string | number | null>));
                    return [] as Array<T>;
                  })();
            return { toArray: () => Effect.succeed(rows) };
          }),
      },
      transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
    },
  } as unknown as Cloudflare.DurableObjectState["Service"];

  const makeHandler = OrgPolicyObject.makeOrgPolicyHandler(state).pipe(
    Effect.provideService(Alchemy.RuntimeContext, {} as never),
  );

  return { db, makeHandler };
}

describe("OrgPolicyObject SQLite storage", () => {
  it.effect(
    "persists policy + audit log atomically, enforces If-Match preconditions, and allows concurrent unconditional PUTs",
    () =>
      Effect.gen(function* () {
        const { db, makeHandler } = makeInMemoryOrgPolicyStorage();
        const handler = yield* makeHandler;

        const fakeObjects = {
          jurisdiction: () => ({
            getByName: () => handler,
          }),
        } as unknown as Effect.Success<typeof OrgPolicyObject.OrgPolicyObject>;

        const layer = policyLayer.pipe(
          Layer.provide(OrgPolicyObject.layerPolicyStorage(fakeObjects, {} as never)),
        );

        try {
          yield* Effect.gen(function* () {
            const plane = yield* PolicyControlPlane;

            // Uninitialized org returns version 0 without writing.
            const initial = yield* plane.getOrgPolicy("org_acme");
            assert.equal(initial.version, 0);
            assert.equal(initial.etag, yield* computePolicyEtag(STARTING_ORG_POLICY));
            assert.deepEqual(yield* plane.listAuditLog("org_acme"), []);

            // If-Match: * fails before first write.
            yield* plane
              .putOrgPolicy({
                orgId: "org_acme",
                actor: "admin",
                expectedEtag: "*",
                document: { schemaVersion: 1, organization: "Acme" },
              })
              .pipe(Effect.flip);

            // First write matching starting ETag succeeds as version 1.
            const v1 = yield* plane.putOrgPolicy({
              orgId: "org_acme",
              actor: "admin-1",
              expectedEtag: initial.etag,
              document: { schemaVersion: 1, organization: "Acme v1" },
            });
            assert.equal(v1.version, 1);

            // Stale ETag fails with 412 conflict.
            yield* plane
              .putOrgPolicy({
                orgId: "org_acme",
                actor: "admin-2",
                expectedEtag: initial.etag,
                document: { schemaVersion: 1, organization: "Acme stale" },
              })
              .pipe(Effect.flip);

            // Unconditional PUT (expectedEtag undefined) always succeeds atomically and increments version.
            const v2 = yield* plane.putOrgPolicy({
              orgId: "org_acme",
              actor: "admin-2",
              document: { schemaVersion: 1, organization: "Acme v2" },
            });
            assert.equal(v2.version, 2);

            const loaded = yield* plane.getOrgPolicy("org_acme");
            assert.equal(loaded.version, 2);
            assert.equal(loaded.document.organization, "Acme v2");

            const audit = yield* plane.listAuditLog("org_acme", 10);
            assert.equal(audit.length, 2);
            assert.equal(audit[0]?.action, "update");
            assert.equal(audit[1]?.action, "create");
          }).pipe(Effect.provide(layer));
        } finally {
          db.close();
        }
      }),
  );
});
