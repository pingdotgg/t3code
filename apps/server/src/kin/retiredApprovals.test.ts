import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthStandardClientScopes,
  KinActionId,
  KinAgentId,
  KinApprovalRpcs,
  KinKeyThumbprint,
  KinLevelRpcs,
  KinOrgId,
  KinPersonId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import { KinIdentity } from "./chat/KinIdentity.ts";
import * as KinPersistence from "./persistence/KinPersistence.ts";
import { makeKinRetiredApprovalHandlers } from "./retiredApprovals.ts";

const rpcs = RpcGroup.make(...KinApprovalRpcs, ...KinLevelRpcs);
const session = {
  sessionId: AuthSessionId.make("retirement-fixture"),
  subject: "browser",
  method: "browser-session-cookie",
  scopes: AuthStandardClientScopes,
} as const;

it.effect(
  "retired requests refuse, the old phone's list is empty, and audit still refuses members",
  () =>
    Effect.gen(function* () {
      const orgId = KinOrgId.make("org_01");
      const owner = { _tag: "person" as const, orgId, personId: KinPersonId.make("rhea") };
      const member = { _tag: "person" as const, orgId, personId: KinPersonId.make("zoya") };
      const thumbprint = KinKeyThumbprint.make("NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs");
      const sql = yield* SqlClient.SqlClient;
      const at = "2026-11-12T09:30:00.000Z";
      yield* sql`INSERT INTO kin_orgs (org_id, name, created_at)
      VALUES (${orgId}, 'Tidewater Freight', ${at})`;
      yield* sql`INSERT INTO kin_people (org_id, person_id, handle, display_name, created_at, access)
      VALUES (${orgId}, ${owner.personId}, 'rhea', 'Rhea', ${at}, 'owner'),
        (${orgId}, ${member.personId}, 'zoya', 'Zoya', ${at}, 'member')`;
      yield* sql`INSERT INTO kin_approver_keys
       (thumbprint, org_id, public_jwk_json, human_id, device_label, platform, hardware,
        attested, state, created_at)
       VALUES (${thumbprint}, ${orgId}, '{}', ${owner.personId}, 'Pixel 9', 'android', 'tee',
         1, 'active', 0)`;

      const handlersFor = (person: typeof owner) =>
        Layer.build(
          Layer.merge(
            Layer.mock(KinIdentity)({
              owner,
              resolve: () => Effect.succeed([person]),
              isAgentThread: () => false,
              isLeadThread: () => false,
            }),
            Layer.succeed(SqlClient.SqlClient, sql),
          ),
        ).pipe(
          Effect.flatMap((services) =>
            makeKinRetiredApprovalHandlers(session, Option.some(services)),
          ),
          Effect.flatMap((handlers) =>
            RpcTest.makeClient(rpcs).pipe(Effect.provide(rpcs.toLayer(handlers))),
          ),
        );

      const ownerClient = yield* handlersFor(owner);
      assert.deepStrictEqual(yield* ownerClient["kin.approvals.listKeys"]({ orgId }), {
        keys: [],
        activity: [],
      });

      const actionId = KinActionId.make("act_01");
      const coordinate = "A".repeat(43);
      const retired = {
        reason: "unavailable" as const,
        message: "Approvals were removed from Kin. Nothing waits on you here.",
      };
      const approvals = yield* Effect.all([
        ownerClient["kin.approvals.list"]({ orgId }).pipe(Stream.runDrain, Effect.flip),
        ownerClient["kin.approvals.get"]({ actionId }).pipe(Effect.flip),
        ownerClient["kin.approvals.challenge"]({ actionId }).pipe(Effect.flip),
        ownerClient["kin.approvals.submitGrant"]({ compact: "invented.grant.jws" }).pipe(
          Effect.flip,
        ),
        ownerClient["kin.approvals.reject"]({ actionId, revision: 1 }).pipe(Effect.flip),
        ownerClient["kin.approvals.keyChallenge"]({}).pipe(Effect.flip),
        ownerClient["kin.approvals.registerKey"]({
          orgId,
          publicJwk: { kty: "EC", crv: "P-256", x: coordinate, y: coordinate },
          platform: "android",
          challenge: "fixture",
          deviceLabel: "Pixel 9",
        }).pipe(Effect.flip),
        ownerClient["kin.approvals.revokeKey"]({ orgId, thumbprint }).pipe(Effect.flip),
      ]);
      for (const refusal of approvals)
        assert.include(refusal, { _tag: "KinApprovalError", ...retired });

      const level = { orgId, agentId: KinAgentId.make("lead"), level: "L1" } as const;
      const changes = yield* Effect.all([
        ownerClient["kin.levels.lower"](level).pipe(Effect.flip),
        ownerClient["kin.levels.raise"](level).pipe(Effect.flip),
      ]);
      for (const refusal of changes) assert.include(refusal, { _tag: "KinChatError", ...retired });

      const memberClient = yield* handlersFor(member);
      assert.include(yield* memberClient["kin.audit.list"]({ orgId, limit: 1 }).pipe(Effect.flip), {
        _tag: "KinApprovalError",
        reason: "not_owner",
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(KinPersistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
    ),
);
