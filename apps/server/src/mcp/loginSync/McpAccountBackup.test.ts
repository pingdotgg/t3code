import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import { RELAY_ENVIRONMENT_CREDENTIAL_SECRET, RELAY_URL_SECRET } from "../../cloud/config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpAccountBackup from "./McpAccountBackup.ts";
import * as Crypto from "./McpLoginSyncCrypto.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const decodeBody = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      serverKey: Schema.String,
      version: Schema.Number,
      ciphertext: Schema.String,
      revoked: Schema.Boolean,
    }),
  ),
);

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: string;
}

/** A relay that keeps the newest version of each grant, as the real one does. */
const newestWinsRelay = () => {
  const grants = new Map<string, ReturnType<typeof decodeBody>>();
  return (request: Sent): Response => {
    if (request.method === "PUT") {
      const grant = decodeBody(request.body);
      if (grant.version <= (grants.get(grant.serverKey)?.version ?? -1)) {
        return Response.json({ _tag: "Conflict" }, { status: 409 });
      }
      grants.set(grant.serverKey, grant);
      return Response.json({ ok: true });
    }
    const grant = grants.get(request.url.slice(request.url.lastIndexOf("/") + 1));
    return grant
      ? Response.json({
          ...grant,
          environmentId: "env-desktop",
          updatedAt: "2026-12-24T12:00:00.000Z",
        })
      : Response.json({ _tag: "NotFound" }, { status: 404 });
  };
};

const layerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-mcp-account-backup-test-",
});

/** A real secret store and environment identity over a temp directory, and a fake relay. */
const setup = (respond: (request: Sent) => Response, options: { linked?: boolean } = {}) => {
  const sent: Array<Sent> = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const next = {
        method: request.method,
        url: url.toString(),
        authorization: request.headers.authorization,
        body: request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
      };
      sent.push(next);
      return HttpClientResponse.fromWeb(request, respond(next));
    }),
  );
  const seed = Layer.effectDiscard(
    Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set("mcp-local-grant", bytes("local grant"));
      if (options.linked === false) return;
      yield* secrets.set(RELAY_URL_SECRET, bytes("https://relay.example.test"));
      yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, bytes("environment-credential"));
    }),
  );
  const layer = McpAccountBackup.layer.pipe(
    Layer.provideMerge(seed),
    Layer.provideMerge(Layer.mergeAll(ServerSecretStore.layer, ServerEnvironment.layerIdentity)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { sent, layer };
};

it.effect("uploads only the sealed bytes, and reads back the newest version", () => {
  const relay = setup(newestWinsRelay());
  const accessToken = "access-token-that-must-not-leave";
  const key = crypto.getRandomValues(new Uint8Array(32));
  const aad = bytes("server");
  const sealed = Crypto.seal(key, bytes(accessToken), aad);
  const older = Crypto.seal(key, bytes("older"), aad);
  return Effect.gen(function* () {
    const backup = yield* McpAccountBackup.McpAccountBackup;
    const upload = (version: number, ciphertext: Uint8Array) =>
      backup.uploadGrant({ serverKey: "server-1", version, sealed: ciphertext, revoked: false });

    assert.strictEqual(yield* upload(2, sealed), "stored");
    assert.strictEqual(yield* upload(1, older), "stale");
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
      .getEnvironmentId;

    const request = relay.sent[0]!;
    assert.strictEqual(request.method, "PUT");
    assert.strictEqual(
      request.url,
      `https://relay.example.test/v1/environments/${environmentId}/login-sync/grants`,
    );
    assert.strictEqual(request.authorization, "Bearer environment-credential");
    assert.deepStrictEqual(decodeBody(request.body), {
      serverKey: "server-1",
      version: 2,
      ciphertext: Buffer.from(sealed).toString("base64"),
      revoked: false,
    });
    assert.notInclude(request.body, accessToken);
    assert.notInclude(request.body, Buffer.from(accessToken).toString("base64"));

    const newest = yield* backup.downloadGrant("server-1");
    assert.strictEqual(newest?.version, 2);
    assert.deepStrictEqual(newest?.sealed, sealed);
    assert.strictEqual(yield* backup.downloadGrant("server-2"), undefined);
  }).pipe(Effect.provide(relay.layer));
});

it.effect(
  "fails on a refused credential, rather than reporting no backup, and keeps secrets",
  () => {
    const relay = setup(() =>
      Response.json(
        {
          _tag: "RelayAuthInvalidError",
          code: "auth_invalid",
          reason: "not_authorized",
          traceId: "trace-1",
        },
        { status: 401 },
      ),
    );
    return Effect.gen(function* () {
      const backup = yield* McpAccountBackup.McpAccountBackup;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      for (const call of [
        Effect.asVoid(backup.downloadGrant("server-1")),
        Effect.asVoid(backup.downloadWrappedKey),
        Effect.asVoid(
          backup.uploadGrant({
            serverKey: "server-1",
            version: 1,
            sealed: bytes("sealed"),
            revoked: false,
          }),
        ),
      ]) {
        const error = yield* Effect.flip(call);
        assert.strictEqual(error._tag, "McpAccountBackupError");
      }
      const grant = yield* secrets.get("mcp-local-grant");
      assert.deepStrictEqual(Option.getOrThrow(grant), bytes("local grant"));
    }).pipe(Effect.provide(relay.layer));
  },
);

it.effect("moves wrap keys as bytes", () => {
  const relay = setup((request) =>
    request.url.endsWith("/wrapped-key")
      ? Response.json({ wrappedKey: "AQID" })
      : request.url.endsWith("/wrapped-keys")
        ? Response.json({ stored: ["env-desktop"] })
        : Response.json({ ok: true }),
  );
  return Effect.gen(function* () {
    const backup = yield* McpAccountBackup.McpAccountBackup;
    yield* backup.publishWrapKey(new Uint8Array([4, 5, 6]));
    const stored = yield* backup.uploadWrappedKeys([
      { environmentId: EnvironmentId.make("env-desktop"), wrappedKey: new Uint8Array([7, 8, 9]) },
    ]);
    assert.deepStrictEqual(stored, [EnvironmentId.make("env-desktop")]);
    assert.deepStrictEqual(yield* backup.downloadWrappedKey, new Uint8Array([1, 2, 3]));
    assert.deepStrictEqual(
      relay.sent.slice(0, 2).map((request) => request.body),
      ['{"publicKey":"BAUG"}', '{"wraps":[{"environmentId":"env-desktop","wrappedKey":"BwgJ"}]}'],
    );
  }).pipe(Effect.provide(relay.layer));
});

it.effect("does nothing on an environment that is not linked to T3 Connect", () => {
  const relay = setup(newestWinsRelay(), { linked: false });
  return Effect.gen(function* () {
    const backup = yield* McpAccountBackup.McpAccountBackup;
    assert.strictEqual(
      yield* backup.uploadGrant({
        serverKey: "server-1",
        version: 1,
        sealed: bytes("sealed"),
        revoked: false,
      }),
      "not-linked",
    );
    assert.strictEqual(yield* backup.downloadGrant("server-1"), undefined);
    assert.strictEqual(relay.sent.length, 0);
  }).pipe(Effect.provide(relay.layer));
});
