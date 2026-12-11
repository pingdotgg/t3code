import { assert, it } from "@effect/vitest";
import { EnvironmentId, type AuditLogEntry, type StoredOrgPolicy } from "@t3tools/contracts";
import { signPolicyReadToken } from "@t3tools/shared/planaPolicyToken";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import { applyAiGatewayPolicy } from "./aiGateway.ts";
import { ClerkTokenRejected } from "./clerkAuth.ts";
import * as PolicyHttp from "./http.ts";
import { signSandboxBackupToken } from "./sandboxBackup.ts";
import {
  PolicyControlPlane,
  PolicyStorage,
  computePolicyEtag,
  layer as policyLayer,
} from "./service.ts";
import { applyPlanaReadOverlay } from "./worker.ts";

/** Thin in-memory `PolicyStorage` fake so tests exercise `service.ts` persistence/CAS/ETag logic directly. */
const layerFakePolicyStorage = () => {
  const policies = new Map<string, StoredOrgPolicy>();
  const audit: Array<AuditLogEntry> = [];
  return {
    policies,
    audit,
    layer: Layer.succeed(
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
    ),
  };
};

const makeTestLayer = () => {
  const fake = layerFakePolicyStorage();
  return {
    ...fake,
    layer: policyLayer.pipe(Layer.provide(fake.layer)),
  };
};

const makeClerkVerifier =
  (tokens: Record<string, { userId: string; orgId: string | null; orgRole: string | null }>) =>
  (token: string) => {
    const claims = tokens[token];
    return claims !== undefined
      ? Effect.succeed(claims)
      : Effect.fail(new ClerkTokenRejected({ cause: "test" }));
  };

it.effect("validates org policies", () =>
  Effect.gen(function* () {
    const { layer } = makeTestLayer();
    yield* Effect.gen(function* () {
      const plane = yield* PolicyControlPlane;

      const saved = yield* plane.putOrgPolicy({
        orgId: "acme",
        actor: "minoo@plana.se",
        document: {
          schemaVersion: 1,
          organization: "Acme Fastigheter",
          ui: { shell: "plana", hidden: ["git", "dev", "modelPicker"] },
          clientSettings: {
            toolCallVisibility: { value: "zen", locked: false },
            language: { value: "sv", locked: true },
          },
        },
      });
      assert.equal(saved.version, 1);

      const repeated = yield* Effect.exit(
        plane.putOrgPolicy({
          orgId: "acme",
          actor: "minoo@plana.se",
          document: {
            schemaVersion: 1,
            organization: "Acme Fastigheter",
            limits: {
              providers: {
                instances: {
                  claudeAgent: {
                    locked: true,
                    environment: [
                      { name: "HTTPS_PROXY", value: "http://one" },
                      { name: "HTTPS_PROXY", value: "http://two" },
                    ],
                  },
                },
              },
            },
          },
        }),
      );
      assert.isTrue(Exit.isFailure(repeated));

      // Invalid client setting key is rejected before saving.
      yield* plane
        .putOrgPolicy({
          orgId: "acme",
          actor: "minoo@plana.se",
          document: {
            schemaVersion: 1,
            organization: "Acme",
            clientSettings: { unknownClientKey: { value: true, locked: false } },
          },
        })
        .pipe(Effect.flip);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "GET is read-only (version 0 without storage writes), enforces auth, and returns 304 on matching ETag",
  () =>
    Effect.gen(function* () {
      const { layer, policies, audit } = makeTestLayer();
      const policySigningKey = Redacted.make("policy-hmac-signing-key");
      const newOrgReadToken = yield* signPolicyReadToken(policySigningKey, {
        orgId: "new-org",
        userId: "user_new",
      });
      const acmeReadToken = yield* signPolicyReadToken(policySigningKey, {
        orgId: "acme",
        userId: "user_acme",
      });
      const backupKey = Redacted.make("backup-hmac-secret");
      const auth: PolicyHttp.PolicyHttpAuthConfig = {
        verifyClerkToken: makeClerkVerifier({
          "acme-admin-jwt": { userId: "user_acme", orgId: "acme", orgRole: "org:admin" },
          "missing-admin-jwt": {
            userId: "user_missing",
            orgId: "missing-org",
            orgRole: "org:admin",
          },
        }),
        policySigningKey,
        backup: {
          tokenKey: backupKey,
          getParentCredentials: Effect.succeed({
            endpoint: "https://acct.eu.r2.cloudflarestorage.com",
            bucketName: "plana-sandbox-backups",
            region: "auto",
            accessKeyId: "r2-key-id",
            secretAccessKey: "r2-secret",
          }),
        },
      };
      const { handler } = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            PolicyHttp.layer(auth).pipe(Layer.provide([layer, HttpServer.layerServices])),
            { disableLogger: true },
          ),
        ),
        ({ dispose }) => Effect.promise(dispose),
      );

      const runRequest = (input: {
        method: string;
        url: string;
        headers?: Record<string, string>;
        body?: unknown;
      }) =>
        Effect.promise(() =>
          handler(
            new Request(`https://policy.plana.local${input.url}`, {
              method: input.method,
              headers: {
                ...(input.body !== undefined ? { "content-type": "application/json" } : {}),
                ...input.headers,
              },
              ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
            }),
          ),
        );

      const unauth = yield* runRequest({ method: "GET", url: "/v1/orgs/acme/policy" });
      assert.equal(unauth.status, 401);

      // Raw signing key must never be accepted directly as a bearer token, and org-scoped HMAC tokens cannot cross tenants.
      const rawKeyRejected = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/new-org/policy",
        headers: { authorization: "Bearer policy-hmac-signing-key" },
      });
      assert.equal(rawKeyRejected.status, 401);
      const crossOrgRejected = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${newOrgReadToken}` },
      });
      assert.equal(crossOrgRejected.status, 403);

      // Pure read-only GET on uninitialized org returns STARTING_ORG_POLICY with version 0 and writes nothing.
      const started = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/new-org/policy",
        headers: { authorization: `Bearer ${newOrgReadToken}` },
      });
      assert.equal(started.status, 200);
      assert.equal(started.headers.get("x-policy-version"), "0");
      assert.deepEqual(yield* Effect.promise(() => started.json()), STARTING_ORG_POLICY);
      assert.isFalse(policies.has("new-org"));
      assert.deepEqual(audit, []);

      const startedAgain = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/new-org/policy",
        headers: { authorization: `Bearer ${newOrgReadToken}` },
      });
      assert.equal(startedAgain.headers.get("etag"), started.headers.get("etag"));
      assert.equal(startedAgain.headers.get("x-policy-version"), "0");

      // Admin reads version 0 policy and saves using its ETag; first PUT persists version 1.
      const acmeRead0 = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
      });
      assert.equal(acmeRead0.status, 200);
      assert.equal(acmeRead0.headers.get("x-policy-version"), "0");
      const startingEtag = acmeRead0.headers.get("etag")!;
      assert.equal(startingEtag, yield* computePolicyEtag(STARTING_ORG_POLICY));

      const document = {
        schemaVersion: 1,
        organization: "Acme Fastigheter",
        ui: { shell: "plana", hidden: ["git", "dev"] },
      };
      const put = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: {
          authorization: "Bearer acme-admin-jwt",
          "if-match": startingEtag,
          "x-actor": "minoo@plana.se",
        },
        body: document,
      });
      assert.equal(put.status, 200);
      const etag = put.headers.get("etag");
      assert.isString(etag);
      assert.equal(put.headers.get("x-policy-version"), "1");

      const preflight = yield* runRequest({
        method: "OPTIONS",
        url: "/v1/orgs/acme/policy",
        headers: {
          origin: "https://app.plana.se",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization,b3,traceparent,x-actor",
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
      const allowedHeaders = (preflight.headers.get("access-control-allow-headers") ?? "")
        .toLowerCase()
        .split(",")
        .map((header) => header.trim());
      assert.includeMembers(allowedHeaders, ["authorization", "b3", "traceparent", "x-actor"]);

      const getFresh = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${acmeReadToken}`, origin: "https://app.plana.se" },
      });
      assert.equal(getFresh.status, 200);
      assert.equal(getFresh.headers.get("etag"), etag);
      assert.equal(getFresh.headers.get("x-policy-version"), "1");
      assert.equal(getFresh.headers.get("cache-control"), "private, no-store");
      assert.equal(getFresh.headers.get("access-control-allow-origin"), "*");
      assert.include(getFresh.headers.get("access-control-expose-headers") ?? "", "etag");
      assert.deepEqual(yield* Effect.promise(() => getFresh.json()), document);

      const crossOrgDenied = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/other-org/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
      });
      assert.equal(crossOrgDenied.status, 403);

      const malformedPath = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/%20/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
      });
      assert.equal(malformedPath.status, 400);

      const getCached = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${acmeReadToken}`, "if-none-match": etag! },
      });
      assert.equal(getCached.status, 304);
      assert.equal(getCached.headers.get("etag"), etag);

      // Internal shared secret is strictly read-only: cannot PUT policy or read audit log.
      const internalCannotWrite = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${acmeReadToken}` },
        body: { schemaVersion: 1, organization: "Acme" },
      });
      assert.equal(internalCannotWrite.status, 403);
      const internalCannotReadAudit = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/audit",
        headers: { authorization: `Bearer ${acmeReadToken}` },
      });
      assert.equal(internalCannotReadAudit.status, 403);

      const badNestedClientSetting = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          clientSettings: { "speechPostProcessingPrompt.typoKey": { value: "x", locked: true } },
        },
      });
      assert.equal(badNestedClientSetting.status, 400);

      const badNestedServerSetting = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: { "storageCleanup.typo": { value: 7, locked: true } },
        },
      });
      assert.equal(badNestedServerSetting.status, 400);

      const unmanageableServerSetting = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: { projectSettingsOverrides: { value: {}, locked: true } },
        },
      });
      assert.equal(unmanageableServerSetting.status, 400);

      // Sandboxes reject a policy holding a credential, so the service must too.
      const credentialSetting = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: {
            providerInstances: {
              value: { gemini: { driver: "antigravity", config: { apiKey: "corp-key" } } },
              locked: true,
            },
          },
        },
      });
      assert.equal(credentialSetting.status, 400);

      const unheldOverridePair = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: { "storageCleanup.worktree": { value: { maxAgeDays: 7 }, locked: true } },
        },
      });
      assert.equal(unheldOverridePair.status, 400);

      const plaintextSourceControlToken = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: {
            "sourceControlHosts.github": {
              value: { tokens: { "github.com": "ghp_plaintext" } },
              locked: true,
            },
          },
        },
      });
      assert.equal(plaintextSourceControlToken.status, 400);

      for (const tag of ['"stale-etag"', "", "W/", "W/*"]) {
        const staleWrite = yield* runRequest({
          method: "PUT",
          url: "/v1/orgs/acme/policy",
          headers: {
            authorization: "Bearer acme-admin-jwt",
            "if-match": tag,
          },
          body: { schemaVersion: 1, organization: "Acme Stale" },
        });
        assert.equal(staleWrite.status, 412);
      }

      const ifMatchStarMissing = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/missing-org/policy",
        headers: { authorization: "Bearer missing-admin-jwt", "if-match": "*" },
        body: { schemaVersion: 1, organization: "Missing" },
      });
      assert.equal(ifMatchStarMissing.status, 412);

      const ifMatchStarExisting = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt", "if-match": "*" },
        body: { schemaVersion: 1, organization: "Acme Exists" },
      });
      assert.equal(ifMatchStarExisting.status, 200);
      const updatedEtag = ifMatchStarExisting.headers.get("etag")!;

      const matchingWrite = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        // Weak, the way a browser sends back a tag Cloudflare weakened when compressing.
        headers: { authorization: "Bearer acme-admin-jwt", "if-match": `W/${updatedEtag}` },
        body: { schemaVersion: 1, organization: "Acme Fresh" },
      });
      assert.equal(matchingWrite.status, 200);

      // Sandbox backup credentials route on PlanaPolicyApi.
      const backupUnauth = yield* runRequest({
        method: "GET",
        url: "/v1/sandbox-backup-credentials",
      });
      assert.equal(backupUnauth.status, 403);

      const envId = EnvironmentId.make("env-0123456789abcdef01234567");
      const backupToken = yield* signSandboxBackupToken(backupKey, envId);
      const backupOk = yield* runRequest({
        method: "GET",
        url: "/v1/sandbox-backup-credentials",
        headers: { authorization: backupToken },
      });
      assert.equal(backupOk.status, 200);
      assert.include(backupOk.headers.get("cache-control") ?? "", "no-store");
      const creds = (yield* Effect.promise(() => backupOk.json())) as Record<string, string>;
      assert.equal(creds.Bucket, "plana-sandbox-backups");
      assert.equal(creds.Prefix, `${envId}/`);
      assert.equal(creds.Endpoint, "https://acct.eu.r2.cloudflarestorage.com");
      assert.equal(creds.AccessKeyId, "r2-key-id");
      assert.isString(creds.Token);
      assert.isString(creds.SecretAccessKey);
    }),
);

it.effect("returns 503 for /v1/sandbox-backup-credentials when backups are not configured", () =>
  Effect.gen(function* () {
    const { layer } = makeTestLayer();
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          PolicyHttp.layer({
            verifyClerkToken: makeClerkVerifier({}),
          }).pipe(Layer.provide([layer, HttpServer.layerServices])),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const res = yield* Effect.promise(() =>
      handler(new Request("https://policy.plana.local/v1/sandbox-backup-credentials")),
    );
    assert.equal(res.status, 503);
  }),
);

it.effect(
  "overlays AI Gateway pins only for read callers without leaking tokens to org admins",
  () =>
    Effect.gen(function* () {
      const { layer } = makeTestLayer();
      let gatewayToken = "cf-aig-token-v1";
      const policySigningKey = Redacted.make("policy-hmac-signing-key");
      const acmeSandboxToken = yield* signPolicyReadToken(policySigningKey, {
        orgId: "acme",
        userId: "user_acme",
      });
      const auth: PolicyHttp.PolicyHttpAuthConfig = {
        verifyClerkToken: makeClerkVerifier({
          "acme-admin-jwt": { userId: "user_acme", orgId: "acme", orgRole: "org:admin" },
        }),
        policySigningKey,
        overlayReadPolicy: ({ orgId, document }) =>
          Effect.sync(() =>
            applyAiGatewayPolicy(document, {
              accountId: "cf-acct-1",
              gatewayId: "plana",
              gatewayToken,
              orgId,
            }),
          ),
      };
      const { handler } = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            PolicyHttp.layer(auth).pipe(Layer.provide([layer, HttpServer.layerServices])),
            { disableLogger: true },
          ),
        ),
        ({ dispose }) => Effect.promise(dispose),
      );

      const runRequest = (input: {
        method: string;
        url: string;
        headers?: Record<string, string>;
        body?: unknown;
      }) =>
        Effect.promise(() =>
          handler(
            new Request(`https://policy.plana.local${input.url}`, {
              method: input.method,
              headers: {
                ...(input.body !== undefined ? { "content-type": "application/json" } : {}),
                ...input.headers,
              },
              ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
            }),
          ),
        );

      // Admin reads the clean stored policy (no gateway token) and saves back with If-Match.
      const adminRead = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt" },
      });
      assert.equal(adminRead.status, 200);
      const adminEtag = adminRead.headers.get("etag")!;
      const adminBody = yield* Effect.promise(() => adminRead.text());
      assert.notInclude(adminBody, gatewayToken);
      assert.deepEqual(JSON.parse(adminBody), STARTING_ORG_POLICY);

      // Sandbox read caller receives the overlaid AI Gateway routing and a distinct ETag.
      const sandboxRead = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${acmeSandboxToken}` },
      });
      assert.equal(sandboxRead.status, 200);
      const sandboxEtagV1 = sandboxRead.headers.get("etag")!;
      assert.notEqual(sandboxEtagV1, adminEtag);
      const sandboxDoc = (yield* Effect.promise(() => sandboxRead.json())) as {
        limits?: {
          providers?: {
            instances?: {
              claudeAgent?: {
                locked?: boolean;
                environment?: ReadonlyArray<{ name: string; value: string; sensitive?: boolean }>;
              };
            };
          };
        };
      };
      const claudeEnv = sandboxDoc.limits?.providers?.instances?.claudeAgent?.environment;
      assert.equal(sandboxDoc.limits?.providers?.instances?.claudeAgent?.locked, true);
      const customHeaders = claudeEnv?.find((entry) => entry.name === "ANTHROPIC_CUSTOM_HEADERS");
      assert.equal(customHeaders?.sensitive, true);
      assert.include(customHeaders?.value ?? "", `cf-aig-authorization: Bearer ${gatewayToken}`);
      assert.include(customHeaders?.value ?? "", 'cf-aig-metadata: {"orgId":"acme"}');

      // Matching ETag returns 304 Not Modified.
      const cached = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${acmeSandboxToken}`, "if-none-match": sandboxEtagV1 },
      });
      assert.equal(cached.status, 304);

      // Rotating the gateway token busts the sandbox ETag so sandboxes fetch the new token.
      gatewayToken = "cf-aig-token-v2";
      const afterRotation = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: `Bearer ${acmeSandboxToken}`, "if-none-match": sandboxEtagV1 },
      });
      assert.equal(afterRotation.status, 200);
      assert.notEqual(afterRotation.headers.get("etag"), sandboxEtagV1);
      assert.include(yield* Effect.promise(() => afterRotation.text()), "cf-aig-token-v2");

      // Admin PUT with the original stored ETag still succeeds cleanly.
      const adminWrite = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-jwt", "if-match": adminEtag },
        body: { ...STARTING_ORG_POLICY, organization: "Acme Updated" },
      });
      assert.equal(adminWrite.status, 200);
    }),
);

it("applyPlanaReadOverlay injects the shared plana theme and locked Executor MCP", () => {
  const overlaid = applyPlanaReadOverlay(STARTING_ORG_POLICY, {
    executor: { url: "https://executor.example/mcp", token: "exec-secret" },
  });
  assert.isTrue((overlaid.themes ?? []).some((theme) => theme.id === "plana"));
  assert.deepEqual(overlaid.settings?.["mcpAppPages.server"], {
    value: "executor",
    locked: true,
  });
  assert.deepEqual(overlaid.settings?.["mcpServers.executor"], {
    value: {
      enabled: true,
      transport: {
        type: "http",
        url: "https://executor.example/mcp",
        headers: [{ name: "Authorization", value: "Bearer exec-secret", sensitive: true }],
        alwaysLoad: true,
      },
    },
    locked: true,
  });
});

it.effect("static read token reads any org; org tokens are scoped to their org", () =>
  Effect.gen(function* () {
    const { layer } = makeTestLayer();
    const auth: PolicyHttp.PolicyHttpAuthConfig = {
      verifyClerkToken: makeClerkVerifier({}),
      readToken: Redacted.make("read-secret"),
      orgTokens: {
        acme: {
          read: Redacted.make("acme-read-secret"),
          admin: Redacted.make("acme-admin-secret"),
        },
      },
    };
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          PolicyHttp.layer(auth).pipe(Layer.provide([layer, HttpServer.layerServices])),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const request = (method: string, orgId: string, token: string, body?: unknown) =>
      Effect.promise(() =>
        handler(
          new Request(`https://policy.plana.local/v1/orgs/${orgId}/policy`, {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              ...(body !== undefined ? { "content-type": "application/json" } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
        ),
      );

    assert.equal((yield* request("GET", "acme", "read-secret")).status, 200);
    assert.equal((yield* request("GET", "other", "read-secret")).status, 200);
    assert.equal((yield* request("GET", "acme", "acme-read-secret")).status, 200);
    assert.equal((yield* request("GET", "other", "acme-read-secret")).status, 403);
    assert.equal((yield* request("GET", "other", "acme-admin-secret")).status, 403);
    assert.equal((yield* request("PUT", "acme", "read-secret", { schemaVersion: 1 })).status, 403);
    assert.equal(
      (yield* request("PUT", "acme", "acme-read-secret", { schemaVersion: 1 })).status,
      403,
    );
  }),
);
