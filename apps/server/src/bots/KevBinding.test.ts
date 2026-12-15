import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import { TEAM_RELAY_KEY_SECRET } from "../teamRelay/nip98.ts";
import * as KevBinding from "./KevBinding.ts";

const BASE = "https://remote.example.test";
const RELAY_KEY = sha256(new TextEncoder().encode("relay key for the binding test"));

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | undefined;
}

const NostrEvent = Schema.Struct({
  id: Schema.String,
  pubkey: Schema.String,
  tags: Schema.Array(Schema.Array(Schema.String)),
  sig: Schema.String,
});
const decodeEventJson = Schema.decodeSync(Schema.fromJsonString(NostrEvent));
const decodeEvent = (header: string | undefined) =>
  decodeEventJson(Buffer.from((header ?? "").replace(/^Nostr /u, ""), "base64").toString());

const bound = () =>
  Response.json({ success: true, data: { bindingToken: "binding-1", expiresIn: 2_592_000 } });

const harness = (sent: Array<Sent>, bindReply: () => Response | "unreachable" = bound) => {
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      const body = request.body._tag === "Uint8Array" ? request.body.body : undefined;
      sent.push({ url: request.url, method: request.method, headers: request.headers, body });
      if (!request.url.endsWith("/api/v1/kev/bind"))
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ ok: true })));
      const reply = bindReply();
      return reply === "unreachable"
        ? Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: "offline" }),
            }),
          )
        : Effect.succeed(HttpClientResponse.fromWeb(request, reply));
    }),
  );
  const secretStore = ServerSecretStore.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-binding-test-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const settings = ServerSettingsService.layerTest({ teamRelayTruSphereUrl: BASE });
  return SignedHttpClient.layer.pipe(
    Layer.provide(KevBinding.layerSignedHttpCredential),
    Layer.provideMerge(KevBinding.layer),
    Layer.provide(http),
    Layer.provideMerge(Layer.mergeAll(settings, secretStore)),
  );
};

it.effect("signs extension requests with the binding: GET by URL, bodies by hash", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    yield* Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* (yield* KevBinding.KevBinding).bind("google-id-token");
      const client = yield* SignedHttpClient.SignedHttpClient;
      yield* client.execute({ method: "GET", path: "/api/items", query: { page: 1 }, label: "a" });
      yield* client.execute({ method: "PATCH", path: "/api/items/1", json: { done: true } });
    }).pipe(Effect.provide(harness(sent)));

    const [, get, patch] = sent;
    assert.strictEqual(get?.url, `${BASE}/api/items?page=1`);
    assert.strictEqual(get?.headers["x-kev-binding"], "binding-1");
    assert.strictEqual(get?.headers["x-kev-bot"], "a");
    const getEvent = decodeEvent(get?.headers.authorization);
    assert.deepStrictEqual(
      getEvent.tags.filter(([name]) => name !== "nonce"),
      [
        ["u", `${BASE}/api/items?page=1`],
        ["method", "GET"],
      ],
    );
    assert.strictEqual(getEvent.pubkey, bytesToHex(schnorr.getPublicKey(RELAY_KEY)));
    assert.isTrue(schnorr.verify(getEvent.sig, getEvent.id, getEvent.pubkey));

    const patchEvent = decodeEvent(patch?.headers.authorization);
    assert.deepStrictEqual(
      patchEvent.tags.filter(([name]) => name !== "nonce"),
      [
        ["u", `${BASE}/api/items/1`],
        ["method", "PATCH"],
        ["payload", bytesToHex(sha256(patch?.body ?? new Uint8Array()))],
      ],
    );
    assert.strictEqual(patch?.headers["x-kev-bot"], "extension");
  }),
);

it.effect("reports why binding failed, and the binding's state, instead of swallowing it", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    let reply: () => Response | "unreachable" = () =>
      Response.json({ success: false, code: "KEV_ID_TOKEN_INVALID" }, { status: 403 });
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const settings = yield* ServerSettingsService.ServerSettingsService;
      const secrets = yield* ServerSecretStore.ServerSecretStore;

      assert.deepStrictEqual(yield* binding.bind("google-id-token"), {
        _tag: "failed",
        failure: { reason: "no-relay-key" },
      });
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);

      const refused = yield* binding.bind("google-id-token");
      assert.deepStrictEqual(refused, {
        _tag: "failed",
        failure: { reason: "refused", status: 403, code: "KEV_ID_TOKEN_INVALID" },
      });
      const notBound = yield* binding.status;
      assert.strictEqual(notBound.state, "not-bound");
      assert.deepInclude(notBound.lastFailure ?? {}, { reason: "refused", status: 403 });

      reply = () => "unreachable";
      assert.deepStrictEqual(yield* binding.bind("google-id-token"), {
        _tag: "failed",
        failure: { reason: "unreachable" },
      });

      reply = bound;
      const ok = yield* binding.bind("google-id-token");
      assert.strictEqual(ok._tag, "bound");
      const connected = yield* binding.status;
      assert.strictEqual(connected.state, "bound");
      assert.strictEqual(connected.expiresAt, ok._tag === "bound" ? ok.expiresAt : -1);
      assert.isNull(connected.lastFailure);

      yield* settings.updateSettings({ teamRelayTruSphereUrl: "https://other.example.test" });
      assert.strictEqual((yield* binding.status).state, "trusphere-changed");
      yield* settings.updateSettings({ teamRelayTruSphereUrl: BASE });
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, sha256(RELAY_KEY));
      assert.strictEqual((yield* binding.status).state, "key-changed");
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* TestClock.adjust("31 days");
      assert.strictEqual((yield* binding.status).state, "expired");

      yield* settings.updateSettings({ teamRelayTruSphereUrl: "" });
      assert.deepStrictEqual(yield* binding.bind("google-id-token"), {
        _tag: "failed",
        failure: { reason: "no-trusphere-url" },
      });
    }).pipe(Effect.provide(harness(sent, () => reply())));
    // Nothing that was sent carries the token anywhere but the bind body.
    assert.isTrue(sent.every((request) => request.url.endsWith("/api/v1/kev/bind")));
  }),
);

it.effect("says the server isn't connected to TruSphere when no binding exists", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    const error = yield* Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      const client = yield* SignedHttpClient.SignedHttpClient;
      return yield* Effect.flip(client.execute({ method: "GET", path: "/api/items" }));
    }).pipe(Effect.provide(harness(sent)));
    assert.strictEqual(error.reason, "not-configured");
    assert.match(error.message, /isn't connected to TruSphere/u);
    assert.notMatch(error.message, /sign/iu);
    assert.deepStrictEqual(sent, []);
  }),
);
