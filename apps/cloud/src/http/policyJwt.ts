import { signRemotePolicy } from "@t3tools/shared/managedPolicyFile";
import { and, eq, isNull } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Redacted from "effect/Redacted";

import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { organization } from "../persistence/auth-schema.ts";
import { orgPolicies, orgPolicyKeys } from "../persistence/schema.ts";
import { policyUrlOf } from "../policy/policyDocument.ts";
import { decryptPolicyKey } from "../policy/policyKeys.ts";

const notFound = HttpServerResponse.empty({
  status: 404,
  headers: { "cache-control": "no-store" },
});

/**
 * An org's policy, signed for the machines that point here. They ask before anyone has signed in,
 * so it is public. Not in `CabriCodeCloudApi`, because the answer is a token and not JSON.
 */
export const layer = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const db = yield* CloudDb.CloudDb;
    const { authSecret, publicOrigin } = yield* CloudConfig.CloudConfig;
    const answer = Effect.fn("policyJwt.answer")(function* (orgSlug: string) {
      const [found] = yield* db.run("find-signed-policy", (tx) =>
        tx
          .select({
            document: orgPolicies.document,
            id: orgPolicyKeys.id,
            privateKeyEncrypted: orgPolicyKeys.privateKeyEncrypted,
          })
          .from(organization)
          .innerJoin(orgPolicies, eq(orgPolicies.orgId, organization.id))
          .innerJoin(
            orgPolicyKeys,
            and(eq(orgPolicyKeys.orgId, organization.id), eq(orgPolicyKeys.status, "active")),
          )
          .where(and(eq(organization.slug, orgSlug), isNull(organization.suspendedAt))),
      );
      if (!found) return notFound;
      const token = yield* signRemotePolicy({
        document: found.document,
        url: policyUrlOf(publicOrigin, orgSlug),
        privateKey: decryptPolicyKey(authSecret, found),
      }).pipe(Effect.orDie);
      return HttpServerResponse.text(Redacted.value(token), {
        contentType: "application/jwt",
        headers: { "cache-control": "no-store" },
      });
    });
    yield* router.add(
      "GET",
      "/v1/policies/:orgSlug/policy.jwt",
      HttpRouter.params.pipe(
        Effect.flatMap(({ orgSlug = "" }) => answer(orgSlug)),
        CloudDb.dieOnDatabaseError,
      ),
    );
  }),
);
