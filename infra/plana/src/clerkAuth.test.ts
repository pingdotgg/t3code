import { assert, it } from "@effect/vitest";
import type { AuditLogEntry, StoredOrgPolicy } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import { makeClerkTokenVerifier } from "./clerkAuth.ts";
import * as PolicyHttp from "./http.ts";
import { PolicyStorage, layer as policyLayer } from "./service.ts";

const AUDIENCE = "t3-code-relay";

const base64Url = (bytes: Uint8Array | string): string => Buffer.from(bytes).toString("base64url");

const layerFakePolicyStorage = () => {
  const policies = new Map<string, StoredOrgPolicy>();
  const audit: Array<AuditLogEntry> = [];
  return Layer.succeed(
    PolicyStorage,
    PolicyStorage.of({
      getPolicy: (orgId) => Effect.succeed(policies.get(orgId) ?? null),
      writePolicyAndAudit: ({
        orgId,
        expectedEtag,
        startingEtag,
        etag,
        document,
        actor,
        timestamp,
        auditId,
      }) =>
        Effect.sync(() => {
          const existing = policies.get(orgId) ?? null;
          if (expectedEtag === "*") {
            if (existing === null) return { _tag: "conflict" as const };
          } else if (expectedEtag === null) {
            if (existing !== null) return { _tag: "conflict" as const };
          } else if (typeof expectedEtag === "string") {
            const currentEtag = existing === null ? startingEtag : existing.etag;
            if (currentEtag !== expectedEtag) return { _tag: "conflict" as const };
          }
          const nextPolicy: StoredOrgPolicy = {
            orgId,
            version: (existing?.version ?? 0) + 1,
            etag,
            document,
            updatedBy: actor,
            updatedAt: timestamp,
          };
          policies.set(orgId, nextPolicy);
          audit.unshift({
            id: auditId,
            orgId,
            scope: "org_policy",
            action: existing === null ? "create" : "update",
            key: "policy",
            actor,
            summary: `Updated org policy to v${nextPolicy.version} (${document.organization}).`,
            createdAt: timestamp,
          });
          return { _tag: "ok" as const, policy: nextPolicy };
        }),
      listAuditLog: (orgId, limit) =>
        Effect.sync(() => audit.filter((entry) => entry.orgId === orgId).slice(0, limit)),
    }),
  );
};

/** A throwaway signing key standing in for a Clerk instance, so `verifyToken` runs for real. */
const makeClerkInstance = Effect.promise(async () => {
  const keys = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const spki = Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey));
  const jwtKey = `-----BEGIN PUBLIC KEY-----\n${spki.toString("base64")}\n-----END PUBLIC KEY-----`;
  const sign = async (now: number, claims: Record<string, unknown>): Promise<string> => {
    // `cat` is the category Clerk stamps on JWT-template tokens; `verifyToken` checks it.
    const header = base64Url(
      JSON.stringify({ alg: "RS256", typ: "JWT", kid: "ins_test", cat: "cl_B7d4PD222AAA" }),
    );
    const payload = base64Url(
      JSON.stringify({
        iss: "https://clerk.plana.test",
        iat: now,
        nbf: now - 5,
        exp: now + 60,
        ...claims,
      }),
    );
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keys.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    return `${header}.${payload}.${base64Url(new Uint8Array(signature))}`;
  };
  return {
    verifier: makeClerkTokenVerifier({
      key: { jwtKey: Redacted.make(jwtKey) },
      audience: AUDIENCE,
    }),
    // `verifyToken` checks expiry against the wall clock, so these tests run on the live clock.
    sign: (claims: Record<string, unknown>) =>
      Effect.gen(function* () {
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        return yield* Effect.promise(() => sign(now, claims));
      }),
  };
});

it.live("reads the organization and role from a token the Clerk instance signed", () =>
  Effect.gen(function* () {
    const clerk = yield* makeClerkInstance;

    const token = yield* clerk.sign({
      sub: "user_anna",
      aud: AUDIENCE,
      org_id: "org_genova",
      org_role: "org:admin",
    });
    assert.deepEqual(yield* clerk.verifier(token), {
      userId: "user_anna",
      orgId: "org_genova",
      orgRole: "org:admin",
    });

    const noActiveOrg = yield* clerk.sign({
      sub: "user_anna",
      aud: AUDIENCE,
      org_id: null,
      org_role: null,
    });
    assert.deepEqual(yield* clerk.verifier(noActiveOrg), {
      userId: "user_anna",
      orgId: null,
      orgRole: null,
    });
  }),
);

it.live("rejects tokens that are forged, expired, or minted for another audience", () =>
  Effect.gen(function* () {
    const clerk = yield* makeClerkInstance;
    const otherInstance = yield* makeClerkInstance;
    const admin = { sub: "user_anna", org_id: "org_genova", org_role: "org:admin" };
    const past = Math.floor((yield* Clock.currentTimeMillis) / 1000) - 3600;

    const rejected = yield* Effect.all([
      otherInstance.sign({ ...admin, aud: AUDIENCE }),
      clerk.sign({ ...admin, aud: AUDIENCE, iat: past, nbf: past, exp: past + 60 }),
      clerk.sign({ ...admin, aud: "another-service" }),
      // A plain Clerk session token has no `aud`; only the JWT template adds it.
      clerk.sign(admin),
    ]);
    for (const token of rejected) {
      assert.isTrue(Exit.isFailure(yield* Effect.exit(clerk.verifier(token))));
    }
  }),
);

it.live("lets a Clerk organization admin manage only their own organization", () =>
  Effect.gen(function* () {
    const clerk = yield* makeClerkInstance;
    const serviceLayer = policyLayer.pipe(Layer.provide(layerFakePolicyStorage()));
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          PolicyHttp.layer({
            verifyClerkToken: clerk.verifier,
            readToken: Redacted.make("internal-read-secret"),
          }).pipe(Layer.provide([serviceLayer, HttpServer.layerServices])),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const request = (method: "GET" | "PUT", path: string, token: string) =>
      Effect.promise(() =>
        handler(
          new Request(`https://policy.plana.local${path}`, {
            method,
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            ...(method === "PUT"
              ? { body: JSON.stringify({ schemaVersion: 1, organization: "Genova" }) }
              : {}),
          }),
        ),
      ).pipe(Effect.map((response) => response.status));
    const tokenFor = (claims: Record<string, unknown>) => clerk.sign({ aud: AUDIENCE, ...claims });

    const admin = yield* tokenFor({
      sub: "user_anna",
      org_id: "org_genova",
      org_role: "org:admin",
    });
    const member = yield* tokenFor({
      sub: "user_bo",
      org_id: "org_genova",
      org_role: "org:member",
    });
    const noActiveOrg = yield* tokenFor({ sub: "user_cy", org_id: null, org_role: null });

    assert.equal(yield* request("PUT", "/v1/orgs/org_genova/policy", admin), 200);
    assert.equal(yield* request("GET", "/v1/orgs/org_genova/policy", admin), 200);
    assert.equal(yield* request("GET", "/v1/orgs/org_genova/audit", admin), 200);
    const audit = yield* Effect.promise(() =>
      handler(
        new Request("https://policy.plana.local/v1/orgs/org_genova/audit", {
          headers: { authorization: `Bearer ${admin}` },
        }),
      ).then((response) => response.text()),
    );
    assert.include(audit, "clerk:user_anna");

    assert.equal(yield* request("PUT", "/v1/orgs/org_other/policy", admin), 403);
    assert.equal(yield* request("GET", "/v1/orgs/org_other/policy", admin), 403);

    assert.equal(yield* request("PUT", "/v1/orgs/org_genova/policy", member), 403);
    assert.equal(yield* request("GET", "/v1/orgs/org_genova/policy", member), 403);
    assert.equal(yield* request("GET", "/v1/orgs/org_genova/audit", member), 403);
    assert.equal(yield* request("PUT", "/v1/orgs/org_genova/policy", noActiveOrg), 403);

    assert.equal(yield* request("PUT", "/v1/orgs/org_genova/policy", "not-a-token"), 401);
    assert.equal(yield* request("PUT", "/v1/orgs/org_genova/policy", "internal-read-secret"), 403);
    assert.equal(yield* request("GET", "/v1/orgs/org_genova/policy", "internal-read-secret"), 200);
  }),
);
