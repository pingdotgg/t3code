import { it, assert } from "@effect/vitest";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import { signPolicyReadToken } from "@t3tools/shared/planaPolicyToken";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import { applyAiGatewayPolicy } from "./aiGateway.ts";
import { ClerkTokenRejected } from "./clerkAuth.ts";
import * as PolicyHttp from "./http.ts";
import * as PolicyCrypto from "./crypto.ts";
import { PolicyControlPlane, layerMemory } from "./service.ts";
import { applyPlanaReadOverlay } from "./worker.ts";

const makeTestLayer = () => ({
  layer: layerMemory.pipe(Layer.provideMerge(PolicyCrypto.layer())),
});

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

it.effect("HTTP handler enforces auth and returns 304 Not Modified on matching ETag", () =>
  Effect.gen(function* () {
    const { layer } = makeTestLayer();
    const policySigningKey = Redacted.make("shared-policy-hmac-secret");
    const auth = {
      verifyClerkToken: () => Effect.fail(new ClerkTokenRejected({ cause: "test" })),
      readToken: Redacted.make("read-secret"),
      policySigningKey,
      orgTokens: {
        acme: {
          read: Redacted.make("acme-read-secret"),
          admin: Redacted.make("acme-admin-secret"),
        },
        "missing-org": {
          admin: Redacted.make("missing-admin-secret"),
        },
      },
    };
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          PolicyHttp.layer(auth).pipe(Layer.provide([layer, HttpServer.layerServices])),
          {
            disableLogger: true,
          },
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

    const started = yield* runRequest({
      method: "GET",
      url: "/v1/orgs/new-org/policy",
      headers: { authorization: "Bearer read-secret" },
    });
    assert.equal(started.status, 200);
    assert.equal(started.headers.get("x-policy-version"), "1");
    assert.deepEqual(yield* Effect.promise(() => started.json()), STARTING_ORG_POLICY);
    const startedAgain = yield* runRequest({
      method: "GET",
      url: "/v1/orgs/new-org/policy",
      headers: { authorization: "Bearer read-secret" },
    });
    assert.equal(startedAgain.headers.get("etag"), started.headers.get("etag"));
    assert.equal(startedAgain.headers.get("x-policy-version"), "1");

    const document = {
      schemaVersion: 1,
      organization: "Acme Fastigheter",
      ui: { shell: "plana", hidden: ["git", "dev"] },
    };
    const put = yield* runRequest({
      method: "PUT",
      url: "/v1/orgs/acme/policy",
      headers: { authorization: "Bearer acme-admin-secret", "x-actor": "minoo@plana.se" },
      body: document,
    });
    assert.equal(put.status, 200);
    const etag = put.headers.get("etag");
    assert.isString(etag);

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
      headers: { authorization: "Bearer acme-read-secret", origin: "https://app.plana.se" },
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
      headers: { authorization: "Bearer acme-read-secret" },
    });
    assert.equal(crossOrgDenied.status, 403);

    // HMAC-signed per-sandbox policy token reads its own org, is denied on other orgs, and cannot write.
    const hmacToken = yield* signPolicyReadToken(policySigningKey, {
      orgId: "acme",
      userId: "user_1",
    });
    const hmacOwnOrg = yield* runRequest({
      method: "GET",
      url: "/v1/orgs/acme/policy",
      headers: { authorization: `Bearer ${hmacToken}` },
    });
    assert.equal(hmacOwnOrg.status, 200);
    const hmacOtherOrg = yield* runRequest({
      method: "GET",
      url: "/v1/orgs/other-org/policy",
      headers: { authorization: `Bearer ${hmacToken}` },
    });
    assert.equal(hmacOtherOrg.status, 403);
    const hmacWriteDenied = yield* runRequest({
      method: "PUT",
      url: "/v1/orgs/acme/policy",
      headers: { authorization: `Bearer ${hmacToken}` },
      body: document,
    });
    assert.equal(hmacWriteDenied.status, 403);

    const malformedPath = yield* runRequest({
      method: "GET",
      url: "/v1/orgs/%20/policy",
      headers: { authorization: "Bearer acme-admin-secret" },
    });
    assert.equal(malformedPath.status, 400);

    const getCached = yield* runRequest({
      method: "GET",
      url: "/v1/orgs/acme/policy",
      headers: { authorization: "Bearer read-secret", "if-none-match": etag! },
    });
    assert.equal(getCached.status, 304);
    assert.equal(getCached.headers.get("etag"), etag);

    const readTokenCannotWrite = yield* runRequest({
      method: "PUT",
      url: "/v1/orgs/acme/policy",
      headers: { authorization: "Bearer read-secret" },
      body: { schemaVersion: 1, organization: "Acme" },
    });
    assert.equal(readTokenCannotWrite.status, 403);

    const badNestedClientSetting = yield* runRequest({
      method: "PUT",
      url: "/v1/orgs/acme/policy",
      headers: { authorization: "Bearer acme-admin-secret" },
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
      headers: { authorization: "Bearer acme-admin-secret" },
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
      headers: { authorization: "Bearer acme-admin-secret" },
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
      headers: { authorization: "Bearer acme-admin-secret" },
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
      headers: { authorization: "Bearer acme-admin-secret" },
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
      headers: { authorization: "Bearer acme-admin-secret" },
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
          authorization: "Bearer acme-admin-secret",
          "if-match": tag,
        },
        body: { schemaVersion: 1, organization: "Acme Stale" },
      });
      assert.equal(staleWrite.status, 412);
    }

    const ifMatchStarMissing = yield* runRequest({
      method: "PUT",
      url: "/v1/orgs/missing-org/policy",
      headers: { authorization: "Bearer missing-admin-secret", "if-match": "*" },
      body: { schemaVersion: 1, organization: "Missing" },
    });
    assert.equal(ifMatchStarMissing.status, 412);

    const ifMatchStarExisting = yield* runRequest({
      method: "PUT",
      url: "/v1/orgs/acme/policy",
      headers: { authorization: "Bearer acme-admin-secret", "if-match": "*" },
      body: { schemaVersion: 1, organization: "Acme Exists" },
    });
    assert.equal(ifMatchStarExisting.status, 200);
    const updatedEtag = ifMatchStarExisting.headers.get("etag")!;

    const matchingWrite = yield* runRequest({
      method: "PUT",
      url: "/v1/orgs/acme/policy",
      // Weak, the way a browser sends back a tag Cloudflare weakened when compressing.
      headers: { authorization: "Bearer acme-admin-secret", "if-match": `W/${updatedEtag}` },
      body: { schemaVersion: 1, organization: "Acme Fresh" },
    });
    assert.equal(matchingWrite.status, 200);
  }),
);

it.effect(
  "overlays AI Gateway pins only for read callers without leaking tokens to org admins",
  () =>
    Effect.gen(function* () {
      const { layer } = makeTestLayer();
      let gatewayToken = "cf-aig-token-v1";
      const auth: PolicyHttp.PolicyHttpAuthConfig = {
        verifyClerkToken: () => Effect.fail(new ClerkTokenRejected({ cause: "test" })),
        orgTokens: {
          acme: {
            read: Redacted.make("acme-read-secret"),
            admin: Redacted.make("acme-admin-secret"),
          },
        },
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
        headers: { authorization: "Bearer acme-admin-secret" },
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
        headers: { authorization: "Bearer acme-read-secret" },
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
        headers: { authorization: "Bearer acme-read-secret", "if-none-match": sandboxEtagV1 },
      });
      assert.equal(cached.status, 304);

      // Rotating the gateway token busts the sandbox ETag so sandboxes fetch the new token.
      gatewayToken = "cf-aig-token-v2";
      const afterRotation = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-read-secret", "if-none-match": sandboxEtagV1 },
      });
      assert.equal(afterRotation.status, 200);
      assert.notEqual(afterRotation.headers.get("etag"), sandboxEtagV1);
      assert.include(yield* Effect.promise(() => afterRotation.text()), "cf-aig-token-v2");

      // Admin PUT with the original stored ETag still succeeds cleanly.
      const adminWrite = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-admin-secret", "if-match": adminEtag },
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
