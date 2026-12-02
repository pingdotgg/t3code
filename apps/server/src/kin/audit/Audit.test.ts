import { pairSession } from "../auth/ProofKeySessions.testkit.ts";
import { kinSecretsTest } from "../lead/layer.testkit.ts";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentId,
  KinOrgId,
  KinPersonId,
  type KinAuditEntry,
  type KinAuditListInput,
} from "@t3tools/contracts";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Kin from "../layer.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { KinAudit, kinAuditHash, layer as auditLayer } from "./Audit.ts";
import { makeKinRetiredApprovalHandlers } from "../retiredApprovals.ts";

const database = Layer.provideMerge(KinPersistence.layer, Sqlite.layerMemory);
const layer = auditLayer.pipe(Layer.provideMerge(database));

const org = Schema.decodeSync(KinOrgId)("org_01");
const otherOrg = Schema.decodeSync(KinOrgId)("org_02");
const defaultOrg = Schema.decodeSync(KinOrgId)("kin-default");
const member = Schema.decodeSync(KinPersonId)("kin-default-member");
const sessionId = AuthSessionId.make("phone-session");

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_orgs (org_id, name, created_at) VALUES
    ('org_01', 'Kin', '2026-11-07T00:00:00.000Z'),
    ('org_02', 'Other', '2026-11-07T00:00:00.000Z')`;
  return yield* KinAudit;
});

// Tests that read entries back expect none to be corrupt.
const listIntact = (audit: KinAudit["Service"], input: KinAuditListInput) =>
  audit.list(input).pipe(
    Effect.map((page) => ({
      ...page,
      entries: page.entries.filter((entry): entry is KinAuditEntry => !("corrupt" in entry)),
    })),
  );

// The append-only triggers refuse every edit; tamper cases drop them to play the attacker.
const allowTampering = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`DROP TRIGGER kin_audit_no_update`;
    yield* sql`DROP TRIGGER kin_audit_no_delete`;
  });

// Five entries in org_01, so each tamper case has a row in the middle to break.
const seedChain = Effect.gen(function* () {
  const audit = yield* seed;
  for (const event of [
    "key_registered",
    "key_confirmed",
    "grant_rejected",
    "key_revoked",
    "credential_check_failed",
  ] as const) {
    yield* audit.append({ orgId: org, event, result: event });
  }
  return audit;
});

describe("KinAudit", () => {
  it.effect("the audit chain detects an edited row", () =>
    Effect.gen(function* () {
      const audit = yield* seedChain;
      const sql = yield* SqlClient.SqlClient;
      assert.deepStrictEqual(yield* audit.verify({ orgId: org }), {
        ok: true,
        checked: 5,
        firstBadSeq: null,
      });

      // Editing the canonical entry, as someone hiding a failure would.
      yield* allowTampering(sql);
      yield* sql`UPDATE kin_audit SET entry_json = replace(entry_json, '"result":"grant_rejected"',
        '"result":"grant_accepted"') WHERE org_id = ${org} AND seq = 3`;
      assert.deepStrictEqual(yield* audit.verify({ orgId: org }), {
        ok: false,
        checked: 2,
        firstBadSeq: 3,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    {
      name: "an edited column",
      tamper: (sql: SqlClient.SqlClient) =>
        sql`UPDATE kin_audit SET event = 'grant_accepted' WHERE org_id = ${org} AND seq = 3`,
    },
    {
      name: "a rehashed edit",
      // The edited row's own hash is recomputed, so only the next row's prevHash gives it away.
      tamper: (sql: SqlClient.SqlClient) =>
        Effect.gen(function* () {
          const [row] = yield* sql<{ entry_json: string }>`
            SELECT entry_json FROM kin_audit WHERE org_id = ${org} AND seq = 3`;
          const { hash: _hash, ...unhashed } = JSON.parse(row!.entry_json);
          const edited = { ...unhashed, result: "grant_accepted" };
          const hash = kinAuditHash(edited);
          yield* sql`UPDATE kin_audit SET entry_json = ${stableStringify({ ...edited, hash })},
            hash = ${hash} WHERE org_id = ${org} AND seq = 3`;
        }),
      firstBadSeq: 4,
    },
    {
      name: "a deleted row",
      tamper: (sql: SqlClient.SqlClient) =>
        sql`DELETE FROM kin_audit WHERE org_id = ${org} AND seq = 3`,
    },
    {
      name: "reordered rows",
      tamper: (sql: SqlClient.SqlClient) =>
        Effect.gen(function* () {
          yield* sql`UPDATE kin_audit SET seq = 100 WHERE org_id = ${org} AND seq = 3`;
          yield* sql`UPDATE kin_audit SET seq = 3 WHERE org_id = ${org} AND seq = 4`;
          yield* sql`UPDATE kin_audit SET seq = 4 WHERE org_id = ${org} AND seq = 100`;
        }),
    },
    {
      name: "an inserted row",
      // A forged entry chained correctly onto seq 2, with every later row shifted down by one.
      tamper: (sql: SqlClient.SqlClient) =>
        Effect.gen(function* () {
          const [prev] = yield* sql<{ hash: string }>`
            SELECT hash FROM kin_audit WHERE org_id = ${org} AND seq = 2`;
          yield* sql`UPDATE kin_audit SET seq = seq + 100 WHERE org_id = ${org} AND seq >= 3`;
          yield* sql`UPDATE kin_audit SET seq = seq - 99 WHERE org_id = ${org} AND seq >= 103`;
          const unhashed = {
            id: "aud_forged",
            orgId: org,
            seq: 3,
            at: "2026-11-08T00:00:00.000Z",
            event: "grant_accepted",
            prevHash: prev!.hash,
          };
          const hash = kinAuditHash(unhashed);
          yield* sql`INSERT INTO kin_audit (id, org_id, seq, at, event, entry_json, prev_hash, hash)
            VALUES ('aud_forged', ${org}, 3, ${Date.parse(unhashed.at)}, 'grant_accepted',
              ${stableStringify({ ...unhashed, hash })}, ${prev!.hash}, ${hash})`;
        }),
      firstBadSeq: 4,
    },
  ])("verify catches $name", ({ tamper, firstBadSeq = 3 }) =>
    Effect.gen(function* () {
      const audit = yield* seedChain;
      const sql = yield* SqlClient.SqlClient;
      yield* audit.append({ orgId: otherOrg, event: "key_registered" });
      yield* allowTampering(sql);
      yield* tamper(sql);
      assert.deepStrictEqual(yield* audit.verify({ orgId: org }), {
        ok: false,
        checked: firstBadSeq - 1,
        firstBadSeq,
      });
      // Chains are per org: the other org's stays intact.
      assert.deepStrictEqual(yield* audit.verify({ orgId: otherOrg }), {
        ok: true,
        checked: 1,
        firstBadSeq: null,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("the database refuses to update or delete audit rows", () =>
    Effect.gen(function* () {
      const audit = yield* seedChain;
      const sql = yield* SqlClient.SqlClient;
      for (const edit of [
        sql`UPDATE kin_audit SET event = 'grant_accepted' WHERE org_id = ${org} AND seq = 3`,
        sql`DELETE FROM kin_audit WHERE org_id = ${org} AND seq = 3`,
      ]) {
        const failure = yield* Effect.flip(edit);
        assert.include(String(failure.reason.cause), "kin_audit is append-only");
      }
      assert.deepStrictEqual(yield* audit.verify({ orgId: org }), {
        ok: true,
        checked: 5,
        firstBadSeq: null,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("concurrent appends form one gapless chain per org", () =>
    Effect.gen(function* () {
      const audit = yield* seed;
      const appended = yield* Effect.all(
        Array.from({ length: 40 }, (_, index) =>
          audit.append({ orgId: index % 2 === 0 ? org : otherOrg, event: "key_registered" }),
        ),
        { concurrency: "unbounded" },
      );
      for (const orgId of [org, otherOrg]) {
        const seqs = appended
          .filter((entry) => entry.orgId === orgId)
          .map((entry) => entry.seq)
          .toSorted((left, right) => left - right);
        assert.deepStrictEqual(
          seqs,
          Array.from({ length: 20 }, (_, index) => index + 1),
        );
        assert.deepStrictEqual(yield* audit.verify({ orgId }), {
          ok: true,
          checked: 20,
          firstBadSeq: null,
        });
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("lists entries a page at a time", () =>
    Effect.gen(function* () {
      const audit = yield* seedChain;
      const first = yield* listIntact(audit, { orgId: org, limit: 2 });
      assert.deepStrictEqual(
        first.entries.map((entry) => entry.seq),
        [1, 2],
      );
      assert.isTrue(first.hasMore);
      const last = yield* listIntact(audit, { orgId: org, afterSeq: 4, limit: 2 });
      assert.deepStrictEqual(
        last.entries.map((entry) => entry.event),
        ["credential_check_failed"],
      );
      assert.isFalse(last.hasMore);
      const all = (yield* listIntact(audit, { orgId: org, limit: 200 })).entries;
      assert.strictEqual(last.entries[0]!.prevHash, all[3]!.hash);
      assert.deepStrictEqual(
        (yield* listIntact(audit, { orgId: otherOrg, limit: 10 })).entries,
        [],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a corrupt row lists as a marker instead of failing the page", () =>
    Effect.gen(function* () {
      const audit = yield* seedChain;
      const sql = yield* SqlClient.SqlClient;
      yield* allowTampering(sql);
      yield* sql`UPDATE kin_audit SET entry_json = '{not json' WHERE org_id = ${org} AND seq = 3`;
      const { entries } = yield* audit.list({ orgId: org, limit: 10 });
      assert.deepStrictEqual(
        entries.map((entry) => ("corrupt" in entry ? `corrupt:${entry.seq}` : entry.event)),
        ["key_registered", "key_confirmed", "corrupt:3", "key_revoked", "credential_check_failed"],
      );
    }).pipe(Effect.provide(layer)),
  );
});

describe("kin.audit RPCs", () => {
  it.effect("only the org owner can list or verify the audit", () =>
    Effect.gen(function* () {
      const kin = yield* Kin.KinServer.pipe(
        Effect.provide(
          Kin.layer.pipe(
            Layer.provide(kinSecretsTest),
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: true }))),
            // Push deep links name the host environment.
            Layer.provide(
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env_kin")),
              }),
            ),
          ),
        ),
      );
      if (Option.isNone(kin.services)) return assert.fail("Avalon Flow services missing");
      const services = kin.services.value;
      const handlersFor = (scopes: AuthenticatedSession["scopes"], kinServices = kin.services) =>
        makeKinRetiredApprovalHandlers(
          { sessionId, subject: "browser", method: "browser-session-cookie", scopes },
          kinServices,
        );
      yield* pairSession(sessionId);
      const ownerHandlers = yield* handlersFor(AuthStandardClientScopes);
      assert.deepStrictEqual(yield* ownerHandlers["kin.audit.verify"]({ orgId: defaultOrg }), {
        ok: true,
        checked: 0,
        firstBadSeq: null,
      });
      assert.include(
        yield* ownerHandlers["kin.audit.list"]({ orgId: otherOrg, limit: 10 }).pipe(Effect.flip),
        { reason: "not_owner" },
      );
      const anonymousHandlers = yield* handlersFor([]);
      assert.include(
        yield* anonymousHandlers["kin.audit.verify"]({ orgId: defaultOrg }).pipe(Effect.flip),
        { reason: "not_owner" },
      );

      // A real non-owner person in the owner's org: membership alone must not open the audit.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, github_login, created_at)
        VALUES (${member}, ${defaultOrg}, 'member', 'Member', NULL, '2026-11-08T00:00:00.000Z')`;
      const identity = Context.get(services, KinIdentity);
      const asMember = Option.some(
        Context.add(services, KinIdentity, {
          ...identity,
          resolve: () =>
            Effect.succeed([{ _tag: "person" as const, orgId: defaultOrg, personId: member }]),
        }),
      );
      const memberHandlers = yield* handlersFor(AuthStandardClientScopes, asMember);
      assert.include(
        yield* memberHandlers["kin.audit.verify"]({ orgId: defaultOrg }).pipe(Effect.flip),
        { reason: "not_owner" },
      );
      assert.include(
        yield* memberHandlers["kin.audit.list"]({ orgId: defaultOrg, limit: 10 }).pipe(Effect.flip),
        { reason: "not_owner" },
      );

      const kinOff = yield* handlersFor(AuthStandardClientScopes, Option.none());
      assert.include(yield* kinOff["kin.audit.verify"]({ orgId: defaultOrg }).pipe(Effect.flip), {
        reason: "disabled",
      });
      yield* sql`ALTER TABLE kin_audit RENAME TO kin_audit_gone`;
      assert.include(
        yield* ownerHandlers["kin.audit.list"]({ orgId: defaultOrg, limit: 10 }).pipe(Effect.flip),
        { reason: "unavailable" },
      );
    }).pipe(Effect.provide(Sqlite.layerMemory)),
  );
});
