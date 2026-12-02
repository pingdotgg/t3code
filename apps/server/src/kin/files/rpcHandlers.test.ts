import { assert, it } from "@effect/vitest";
import {
  AuthAdministrativeClientScopes,
  AuthSessionId,
  KinOrgId,
  KinPersonId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import { layerKinAuthTest } from "../auth/ProofKeySessions.testkit.ts";
import { ownTapOf } from "./rpcHandlers.ts";

// Invented company and sessions only.
const orgId = KinOrgId.make("tidewater");
const rhea = KinPersonId.make("rhea");
const meera = KinPersonId.make("meera");

const cases = [
  // [name, method, pairing provenance, person, session state, counts as their own tap]
  ["paired browser", "browser-session-cookie", "one-time-token", rhea, "live", true],
  ["paired phone", "dpop-access-token", "one-time-token", meera, "live", true],
  ["owner desktop", "bearer-access-token", "desktop-bootstrap", rhea, "live", true],
  [
    "reusable development credential",
    "browser-session-cookie",
    "reusable-dev-token",
    rhea,
    "live",
    false,
  ],
  ["its child session", "dpop-access-token", "reusable-dev-token", rhea, "live", false],
  [
    "device paired before Avalon Flow recorded how",
    "browser-session-cookie",
    "migration",
    rhea,
    "live",
    false,
  ],
  ["issued API key", "bearer-access-token", undefined, rhea, "live", false],
  ["revoked browser", "browser-session-cookie", "one-time-token", rhea, "revoked", false],
  ["expired browser", "browser-session-cookie", "one-time-token", rhea, "expired", false],
  ["removed teammate's phone", "dpop-access-token", "one-time-token", meera, "removed", false],
] as const;

it.layer(layerKinAuthTest("kin-files-own-tap-"))("a person's own tap in Files", (it) => {
  it.effect(
    "is a live session with pairing provenance, never a dev credential, a migrated device or a key",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO kin_orgs (org_id, name, created_at) VALUES (${orgId}, 'Tidewater', 1)`;
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
        VALUES (${rhea}, ${orgId}, 'rhea', 'Rhea', '2026-11-01T00:00:00Z', 'owner'),
          (${meera}, ${orgId}, 'meera', 'Meera', '2026-11-01T00:00:00Z', 'member')`;
        const results: Array<[string, boolean]> = [];
        for (const [name, method, via, person, state, _] of cases) {
          const session: AuthenticatedSession = {
            sessionId: AuthSessionId.make(`s-${name.replaceAll(" ", "-")}`),
            subject: name,
            method,
            scopes: AuthAdministrativeClientScopes,
          };
          yield* sql`INSERT INTO auth_sessions (session_id, subject, method, scopes, issued_at,
            expires_at, revoked_at)
          VALUES (${session.sessionId}, ${session.subject}, ${method},
            ${JSON.stringify(session.scopes)}, '1970-01-01T00:00:00.000Z',
            ${state === "expired" ? "1969-12-31T23:59:59.000Z" : "2099-01-01T00:00:00.000Z"},
            ${state === "revoked" ? "1970-01-01T00:00:00.000Z" : null})`;
          if (via !== undefined)
            yield* sql`INSERT INTO kin_auth_paired_sessions (session_id, via, created_at)
            VALUES (${session.sessionId}, ${via}, 0)`;
          if (state === "removed")
            yield* sql`UPDATE kin_people SET removed_at = '1970-01-01T00:00:00.000Z'
            WHERE person_id = ${person}`;
          results.push([name, yield* ownTapOf(session, orgId, person)]);
          if (state === "removed")
            yield* sql`UPDATE kin_people SET removed_at = NULL WHERE person_id = ${person}`;
        }
        assert.deepStrictEqual(
          results,
          cases.map(([name, , , , , expected]) => [name, expected]),
        );
      }),
  );
});
