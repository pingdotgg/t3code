import { it, assert } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import { makePolicyHttpHandler } from "./http.ts";
import { PolicyControlPlane, PolicyKek, layerMemory } from "./service.ts";

const makeTestLayer = () => {
  const kekLayer = Layer.succeed(PolicyKek, {
    kek: Redacted.make("test-master-kek-32-bytes-minimum-entropy"),
    keyVersion: 1,
  });
  return {
    layer: layerMemory.pipe(Layer.provide(kekLayer)),
  };
};

it.effect("validates policies and resolves the 5-layer cascade per user", () =>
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

      yield* plane.putUserSettings({
        orgId: "acme",
        userId: "anna@acme.se",
        actor: "anna@acme.se",
        settings: {
          toolCallVisibility: "hideSuccessful",
          language: "en",
        },
      });

      const effective = yield* plane.getEffectiveConfig("acme", "anna@acme.se");
      assert.equal(effective.shell, "plana");
      assert.deepEqual(effective.hiddenSurfaces, ["git", "dev", "modelPicker"]);
      // Unlocked org default yields to user override; locked org setting wins.
      assert.equal(effective.clientSettings.toolCallVisibility, "hideSuccessful");
      assert.equal(effective.origins.toolCallVisibility?.origin, "user");
      assert.equal(effective.clientSettings.language, "sv");
      assert.equal(effective.origins.language?.origin, "org_locked");
      assert.isTrue(effective.origins.language?.locked);

      const legacy = yield* plane.putUserSettings({
        orgId: "acme",
        userId: "bo@acme.se",
        actor: "bo@acme.se",
        settings: { confirmQuit: false },
      });
      assert.deepEqual(legacy, { confirmQuit: "direct" });
      const legacyEffective = yield* plane.getEffectiveConfig("acme", "bo@acme.se");
      assert.equal(legacyEffective.clientSettings.confirmQuit, "direct");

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
  "envelope-encrypts org and user secrets without exposing plaintext in metadata or audit log",
  () =>
    Effect.gen(function* () {
      const { layer } = makeTestLayer();
      yield* Effect.gen(function* () {
        const plane = yield* PolicyControlPlane;
        const secretValue = "sk-live-super-secret-value-999";

        const meta = yield* plane.putSecret({
          orgId: "acme",
          name: "OPENAI_API_KEY",
          kind: "encrypted",
          value: Redacted.make(secretValue),
          actor: "minoo@plana.se",
        });
        assert.equal(meta.name, "OPENAI_API_KEY");
        assert.equal(meta.kind, "encrypted");

        const listed = yield* plane.listSecrets("acme");
        assert.lengthOf(listed, 1);
        assert.notInclude(JSON.stringify(listed), secretValue);

        const audit = yield* plane.listAuditLog("acme");
        assert.notInclude(JSON.stringify(audit), secretValue);

        const resolved = yield* plane.resolveSecretPlaintext({
          orgId: "acme",
          name: "OPENAI_API_KEY",
        });
        assert.isNotNull(resolved);
        assert.equal(Redacted.value(resolved!), secretValue);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("HTTP handler enforces auth and returns 304 Not Modified on matching ETag", () =>
  Effect.gen(function* () {
    const { layer } = makeTestLayer();
    const auth = {
      adminToken: Redacted.make("admin-secret"),
      readToken: Redacted.make("read-secret"),
      orgTokens: {
        acme: {
          read: Redacted.make("acme-read-secret"),
          admin: Redacted.make("acme-admin-secret"),
        },
      },
      allowedOrigins: ["https://app.plana.se"],
    };
    const handler = makePolicyHttpHandler(auth);

    const runRequest = (input: {
      method: string;
      url: string;
      headers?: Record<string, string>;
      body?: unknown;
    }) =>
      handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request(`https://policy.plana.local${input.url}`, {
              method: input.method,
              headers: {
                ...(input.body !== undefined ? { "content-type": "application/json" } : {}),
                ...input.headers,
              },
              ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
            }),
          ),
        ),
      );

    yield* Effect.gen(function* () {
      const unauth = yield* runRequest({ method: "GET", url: "/v1/orgs/acme/policy" });
      assert.equal(unauth.status, 401);

      const put = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer admin-secret", "x-actor": "minoo@plana.se" },
        body: {
          schemaVersion: 1,
          organization: "Acme Fastigheter",
          ui: { shell: "plana", hidden: ["git", "dev"] },
        },
      });
      assert.equal(put.status, 200);
      const etag = put.headers.etag;
      assert.isString(etag);

      const getFresh = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer acme-read-secret", origin: "https://app.plana.se" },
      });
      assert.equal(getFresh.status, 200);
      assert.equal(getFresh.headers["access-control-allow-origin"], "https://app.plana.se");

      const crossOrgDenied = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/other-org/policy",
        headers: { authorization: "Bearer acme-read-secret", origin: "https://evil.example" },
      });
      assert.equal(crossOrgDenied.status, 403);
      assert.isUndefined(crossOrgDenied.headers["access-control-allow-origin"]);

      const malformedPath = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/%E0%A4%A/policy",
        headers: { authorization: "Bearer admin-secret" },
      });
      assert.equal(malformedPath.status, 400);

      const getCached = yield* runRequest({
        method: "GET",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer read-secret", "if-none-match": etag! },
      });
      assert.equal(getCached.status, 304);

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
        headers: { authorization: "Bearer admin-secret" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          clientSettings: { "speechPostProcessingPrompt.typoKey": { value: "x", locked: true } },
        },
      });
      assert.equal(badNestedClientSetting.status, 400);

      const badSecretMissingValue = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/secrets",
        headers: { authorization: "Bearer admin-secret" },
        body: { name: "API_KEY", kind: "encrypted" },
      });
      assert.equal(badSecretMissingValue.status, 400);

      const badSecretBlankUserId = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/secrets?userId=%20",
        headers: { authorization: "Bearer admin-secret" },
        body: { name: "API_KEY", kind: "encrypted", value: "abc" },
      });
      assert.equal(badSecretBlankUserId.status, 400);

      const badNestedServerSetting = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer admin-secret" },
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
        headers: { authorization: "Bearer admin-secret" },
        body: {
          schemaVersion: 1,
          organization: "Acme",
          settings: { projectSettingsOverrides: { value: {}, locked: true } },
        },
      });
      assert.equal(unmanageableServerSetting.status, 400);

      const unheldOverridePair = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer admin-secret" },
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
        headers: { authorization: "Bearer admin-secret" },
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

      const staleWrite = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: {
          authorization: "Bearer admin-secret",
          "if-match": '"stale-etag"',
          origin: "https://app.plana.se",
        },
        body: { schemaVersion: 1, organization: "Acme Stale" },
      });
      assert.equal(staleWrite.status, 412);
      assert.equal(staleWrite.headers["access-control-allow-origin"], "https://app.plana.se");

      const matchingWrite = yield* runRequest({
        method: "PUT",
        url: "/v1/orgs/acme/policy",
        headers: { authorization: "Bearer admin-secret", "if-match": etag! },
        body: { schemaVersion: 1, organization: "Acme Fresh" },
      });
      assert.equal(matchingWrite.status, 200);
    }).pipe(Effect.provide(layer));
  }),
);
