import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import type { ServerSettingsError } from "@t3tools/contracts/settings";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import { TEAM_RELAY_KEY_SECRET } from "../teamRelay/nip98.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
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

const boundByRelay = () =>
  Response.json({ success: true, data: { bindingToken: "relay-binding-1", expiresIn: 604_800 } });

const harness = (
  sent: Array<Sent>,
  bindReply: () => Response | "unreachable" = bound,
  relayBindReply: () => Response | "unreachable" = boundByRelay,
  options: {
    /** Runs as a bind route is asked, before it answers. */
    readonly beforeBindReply?: (
      request: HttpClientRequest.HttpClientRequest,
    ) => Effect.Effect<void>;
    /** The secret store KevBinding sees, in front of the real one. */
    readonly secrets?: (
      real: ServerSecretStore.ServerSecretStore["Service"],
    ) => ServerSecretStore.ServerSecretStore["Service"];
  } = {},
) => {
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      const body = request.body._tag === "Uint8Array" ? request.body.body : undefined;
      sent.push({ url: request.url, method: request.method, headers: request.headers, body });
      const relay = request.url.endsWith("/api/v1/trucode/bind-relay");
      if (!request.url.endsWith("/api/v1/kev/bind") && !relay)
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ ok: true })));
      return (options.beforeBindReply?.(request) ?? Effect.void).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const reply = relay ? relayBindReply() : bindReply();
            return reply === "unreachable"
              ? Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      description: "offline",
                    }),
                  }),
                )
              : Effect.succeed(HttpClientResponse.fromWeb(request, reply));
          }),
        ),
      );
    }),
  );
  const realSecretStore = ServerSecretStore.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-binding-test-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const wrapSecrets = options.secrets;
  const secretStore =
    wrapSecrets === undefined
      ? realSecretStore
      : Layer.effect(
          ServerSecretStore.ServerSecretStore,
          Effect.gen(function* () {
            return wrapSecrets(yield* ServerSecretStore.ServerSecretStore);
          }),
        ).pipe(Layer.provide(realSecretStore));
  const settings = ServerSettingsService.layerTest({
    teamRelayTruSphereUrl: BASE,
    teamRelayUrl: "wss://relay.example.test/",
  });
  // The real TeamRelay over the same store, settings and binding, for its key rotation and renewal.
  return TeamRelay.layer.pipe(
    Layer.provide(http),
    Layer.provideMerge(
      SignedHttpClient.layer.pipe(
        Layer.provide(KevBinding.layerSignedHttpCredential),
        Layer.provideMerge(KevBinding.layer),
        Layer.provide(http),
        Layer.provideMerge(Layer.mergeAll(settings, secretStore)),
      ),
    ),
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

const ATTESTATION = { kind: 27241, id: "e".repeat(64), tags: [["aud", BASE]] };

it.effect(
  "binds with the relay's attestation for TruSphere's origin, signed by the relay key",
  () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      const audiences: Array<string> = [];
      const status = yield* Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
        const binding = yield* KevBinding.KevBinding;
        const outcome = yield* binding.bindRelay((audience) =>
          Effect.sync(() => (audiences.push(audience), ATTESTATION)),
        );
        assert.deepStrictEqual(outcome, { _tag: "bound", expiresAt: 604_800_000 });
        return yield* binding.status;
      }).pipe(Effect.provide(harness(sent)));

      assert.deepStrictEqual(audiences, [BASE]);
      assert.deepStrictEqual(status, {
        state: "bound",
        expiresAt: 604_800_000,
        lastFailure: null,
        source: "relay",
      });
      const [post] = sent;
      assert.strictEqual(post?.url, `${BASE}/api/v1/trucode/bind-relay`);
      assert.strictEqual(post?.method, "POST");
      const body = JSON.parse(new TextDecoder().decode(post?.body));
      assert.deepStrictEqual(body.attestation, ATTESTATION);
      assert.isString(body.deviceLabel);
      const event = decodeEvent(post?.headers.authorization);
      assert.strictEqual(event.pubkey, bytesToHex(schnorr.getPublicKey(RELAY_KEY)));
      assert.isTrue(schnorr.verify(event.sig, event.id, event.pubkey));
      assert.deepStrictEqual(
        event.tags.filter(([name]) => name !== "nonce"),
        [
          ["u", `${BASE}/api/v1/trucode/bind-relay`],
          ["method", "POST"],
          ["payload", bytesToHex(sha256(post?.body ?? new Uint8Array()))],
        ],
      );
    }),
);

it.effect(
  "asks for relay trust when the binding is missing or stale, and in a relay binding's last 2 days",
  () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      yield* Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const settings = yield* ServerSettingsService.ServerSettingsService;
        yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
        const binding = yield* KevBinding.KevBinding;
        assert.isTrue(Option.isSome(yield* binding.needsRelayBind));

        // A Google binding renews itself through /kev/bind; relay trust waits until it lapses.
        yield* binding.bind("google-id-token");
        yield* TestClock.adjust("29 days");
        assert.isTrue(Option.isNone(yield* binding.needsRelayBind));
        yield* TestClock.adjust("2 days");
        assert.isTrue(Option.isSome(yield* binding.needsRelayBind));

        yield* binding.bindRelay(() => Effect.succeed(ATTESTATION));
        assert.isTrue(Option.isNone(yield* binding.needsRelayBind));
        yield* TestClock.adjust("4 days");
        assert.isTrue(Option.isNone(yield* binding.needsRelayBind));
        // Signed calls inside the window don't renew a relay binding through /kev/bind.
        sent.length = 0;
        yield* binding.authorize({ endpoint: `${BASE}/x`, body: new Uint8Array(), bot: "b" });
        assert.deepStrictEqual(sent, []);
        yield* TestClock.adjust("1 day");
        yield* TestClock.adjust("1 minute");
        assert.isTrue(Option.isSome(yield* binding.needsRelayBind));
        const headers = yield* binding.authorize({
          endpoint: `${BASE}/x`,
          body: new Uint8Array(),
          bot: "b",
        });
        assert.strictEqual(headers._tag, "Some");
        assert.deepStrictEqual(sent, []);

        yield* settings.updateSettings({ teamRelayTruSphereUrl: "https://other.example.test" });
        assert.isTrue(Option.isSome(yield* binding.needsRelayBind));
        yield* settings.updateSettings({ teamRelayTruSphereUrl: "" });
        assert.isTrue(Option.isNone(yield* binding.needsRelayBind));
      }).pipe(Effect.provide(harness(sent)));
    }),
);

it.effect("keeps why relay trust failed: the relay's code, TruSphere's code, or unreachable", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    let relayReply: () => Response | "unreachable" = () =>
      Response.json({ success: false, code: "RELAY_TRUST_DISABLED" }, { status: 503 });
    yield* Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      const binding = yield* KevBinding.KevBinding;

      const guest = {
        reason: "refused",
        status: 403,
        code: "ATTEST_GUEST",
        step: "relay",
      } as const;
      assert.deepStrictEqual(yield* binding.bindRelay(() => Effect.fail(guest)), {
        _tag: "failed",
        failure: guest,
      });
      assert.deepStrictEqual((yield* binding.status).lastFailure, guest);

      const disabled = yield* binding.bindRelay(() => Effect.succeed(ATTESTATION));
      assert.deepStrictEqual(disabled, {
        _tag: "failed",
        failure: { reason: "refused", status: 503, code: "RELAY_TRUST_DISABLED" },
      });
      assert.deepStrictEqual(
        (yield* binding.status).lastFailure,
        disabled._tag === "failed" ? disabled.failure : null,
      );

      relayReply = () => "unreachable";
      assert.deepStrictEqual(yield* binding.bindRelay(() => Effect.succeed(ATTESTATION)), {
        _tag: "failed",
        failure: { reason: "unreachable" },
      });
      assert.strictEqual((yield* binding.status).state, "not-bound");
    }).pipe(Effect.provide(harness(sent, bound, () => relayReply())));
  }),
);

const idToken = (sub: string) =>
  `h.${Buffer.from(JSON.stringify({ sub })).toString("base64url")}.s`;

it.effect("fingerprints the bound account: another Google person binding changes it", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const settings = yield* ServerSettingsService.ServerSettingsService;
      assert.isTrue(Option.isNone(yield* binding.account));

      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      const first = yield* binding.account;
      assert.isTrue(Option.isSome(first));
      yield* binding.bind(idToken("person-a"));
      assert.deepStrictEqual(yield* binding.account, first);

      yield* binding.bind(idToken("person-b"));
      const second = yield* binding.account;
      assert.isTrue(Option.isSome(second));
      assert.notDeepEqual(second, first);

      // An expired binding authorizes nothing, so it names no one: the add-on must ask again.
      yield* TestClock.adjust("31 days");
      assert.isTrue(Option.isNone(yield* binding.account));
      yield* binding.bind(idToken("person-a"));
      assert.deepStrictEqual(yield* binding.account, first);

      // Another TruSphere makes the binding unusable, so there is no account.
      yield* settings.updateSettings({ teamRelayTruSphereUrl: "https://other.example.test" });
      assert.isTrue(Option.isNone(yield* binding.account));
      yield* settings.updateSettings({ teamRelayTruSphereUrl: BASE });
      yield* binding.forget();
      assert.isTrue(Option.isNone(yield* binding.account));
    }).pipe(Effect.provide(harness(sent)));
  }),
);

it.effect("fingerprints a relay binding by the email the relay attested", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      const attested = (email: string) => ({
        ...ATTESTATION,
        tags: [...ATTESTATION.tags, ["email", email]],
      });
      yield* binding.bindRelay(() => Effect.succeed(attested("a@example.test")));
      const first = yield* binding.account;
      assert.isTrue(Option.isSome(first));
      yield* binding.bindRelay(() => Effect.succeed(attested("A@example.test")));
      assert.deepStrictEqual(yield* binding.account, first);
      // The same key handed to another person is another account.
      yield* binding.bindRelay(() => Effect.succeed(attested("b@example.test")));
      assert.notDeepEqual(yield* binding.account, first);
    }).pipe(Effect.provide(harness(sent)));
  }),
);

it.effect("signs only as the account asked for, judged from the binding it signs with", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const client = yield* SignedHttpClient.SignedHttpClient;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      const personA = Option.getOrThrow(yield* binding.account);
      const asA = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.provideService(effect, SignedHttpClient.SigningAccount, personA);

      const first = yield* Effect.exit(asA(client.execute({ method: "GET", path: "/api/items" })));
      assert.isTrue(Exit.isSuccess(first));
      const signed = sent.length;

      // Another person binds: a request that must be person A's is not signed, nor sent.
      yield* binding.bind(idToken("person-b"));
      const second = yield* Effect.exit(asA(client.execute({ method: "GET", path: "/api/items" })));
      assert.isTrue(Exit.isFailure(second));
      assert.strictEqual(sent.length, signed + 1, "only the bind itself was sent");
      // Without an account asked for, it signs as whoever is bound, as before.
      const anyone = yield* Effect.exit(client.execute({ method: "GET", path: "/api/items" }));
      assert.isTrue(Exit.isSuccess(anyone));
    }).pipe(Effect.provide(harness(sent)));
  }),
);

it.effect("tells listeners the account as the binding is written or forgotten", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const told: Array<KevBinding.AccountChange> = [];
      yield* binding.onAccountChange((account) => Effect.sync(() => void told.push(account)));
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      const personA = yield* binding.account;
      yield* binding.bind(idToken("person-b"));
      const personB = yield* binding.account;
      yield* binding.forget();
      // Each change of account is told as unknown first, as the write begins.
      assert.deepStrictEqual(told, [
        "unknown",
        personA,
        "unknown",
        personB,
        "unknown",
        Option.none(),
      ]);
    }).pipe(Effect.scoped, Effect.provide(harness(sent)));
  }),
);

// ── Ninth round: renewals and notifications ──────────────────────────────────────────────────────

const BINDING_SECRET = "kev-trusphere-binding";

/** Bind answers with a new token each time: binding-1, binding-2, ... */
const numbered = () => {
  let issued = 0;
  return () =>
    Response.json({
      success: true,
      data: { bindingToken: `binding-${++issued}`, expiresIn: 2_592_000 },
    });
};

it.effect(
  "a renewal TruSphere refuses as dead forgets the binding, tells listeners, signs nothing",
  () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      let reply: () => Response | "unreachable" = bound;
      yield* Effect.gen(function* () {
        const binding = yield* KevBinding.KevBinding;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
        yield* binding.bind(idToken("person-a"));
        const told: Array<unknown> = [];
        yield* binding.onAccountChange((change) => Effect.sync(() => void told.push(change)));
        // In the renewal window, TruSphere says the binding was revoked.
        yield* TestClock.adjust("28 days");
        reply = () =>
          Response.json({ success: false, code: "KEV_BINDING_REVOKED" }, { status: 401 });
        sent.length = 0;
        const headers = yield* binding.authorize({
          endpoint: `${BASE}/x`,
          body: new Uint8Array(),
          bot: "b",
        });
        assert.isTrue(Option.isNone(headers), "signed with a binding TruSphere called dead");
        assert.deepStrictEqual(told, ["unknown", Option.none()]);
        assert.isTrue(Option.isNone(yield* binding.account));
        // Only the renewal was sent.
        assert.isTrue(sent.every((request) => request.url.endsWith("/api/v1/kev/bind")));
      }).pipe(Effect.scoped, Effect.provide(harness(sent, () => reply())));
    }),
);

it.effect("a renewal that ends after another person bound never overwrites them", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    let beforeReply: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<void> = () =>
      Effect.void;
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      const personA = Option.getOrThrow(yield* binding.account);
      yield* TestClock.adjust("28 days");
      // Person B binds while A's renewal is in flight; A's renewal answers after.
      let once = true;
      beforeReply = (request) =>
        request.headers["x-kev-binding"] !== undefined && once
          ? Effect.suspend(() => {
              once = false;
              return Effect.asVoid(binding.bind(idToken("person-b")));
            })
          : Effect.void;
      const asA = yield* binding.authorizeRequest({
        url: `${BASE}/x`,
        method: "GET",
        body: undefined,
        bot: "b",
        account: personA,
      });
      assert.isTrue(Option.isNone(asA), "signed as A after B bound");
      const now = yield* binding.account;
      assert.isTrue(Option.isSome(now));
      assert.notDeepEqual(now, Option.some(personA), "A's late renewal overwrote B");
      const anyone = yield* binding.authorize({
        endpoint: `${BASE}/x`,
        body: new Uint8Array(),
        bot: "b",
      });
      // binding-1 is A's, binding-2 B's, binding-3 A's late renewal.
      assert.strictEqual(Option.getOrThrow(anyone)["x-kev-binding"], "binding-2");
    }).pipe(
      Effect.provide(
        harness(sent, numbered(), boundByRelay, {
          beforeBindReply: (request) => beforeReply(request),
        }),
      ),
    );
  }),
);

it.effect(
  "telling listeners reads nothing again, so a stalled store never holds an interrupt",
  () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      const release = yield* Deferred.make<void>();
      let stall = false;
      const stalled = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const binding = yield* KevBinding.KevBinding;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
        const told: Array<unknown> = [];
        yield* binding.onAccountChange((change) => Effect.sync(() => void told.push(change)));
        // From now on a read of the binding never returns, as on a disk that hangs.
        stall = true;
        const binding_ = yield* Effect.forkChild(
          binding.bindRelay(() => Effect.succeed(ATTESTATION)),
        );
        yield* Effect.raceFirst(Deferred.await(stalled), Fiber.await(binding_));
        const interrupting = yield* Effect.forkChild(Fiber.interrupt(binding_));
        const waited = yield* Effect.forkChild(
          Fiber.await(interrupting).pipe(Effect.timeoutOption("1 minute")),
        );
        yield* TestClock.adjust("1 minute");
        assert.isTrue(Option.isSome(yield* Fiber.join(waited)), "the interrupt never ended");
        assert.strictEqual(told.length, 2);
        assert.strictEqual(told[0], "unknown");
        assert.isTrue(Option.isSome(told[1] as Option.Option<string>));
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.scoped,
        Effect.provide(
          harness(sent, bound, boundByRelay, {
            secrets: (real) => ({
              ...real,
              get: (name) =>
                Effect.suspend(() =>
                  stall && name === BINDING_SECRET
                    ? Deferred.succeed(stalled, undefined).pipe(
                        Effect.andThen(Effect.uninterruptible(Deferred.await(release))),
                        Effect.andThen(real.get(name)),
                      )
                    : real.get(name),
                ),
            }),
          }),
        ),
      );
    }),
);

it.effect("a write whose outcome is unknown tells listeners so", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    let failWrites = false;
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      const told: Array<unknown> = [];
      yield* binding.onAccountChange((change) => Effect.sync(() => void told.push(change)));
      failWrites = true;
      yield* binding.bind(idToken("person-b"));
      yield* binding.forget();
      // Each told as unknown as it begins, and again as it fails.
      assert.deepStrictEqual(told, ["unknown", "unknown", "unknown", "unknown"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        harness(sent, bound, boundByRelay, {
          secrets: (real) => ({
            ...real,
            // Decided as each write runs: `forget` is built once, when the service starts.
            set: (name, value) =>
              Effect.suspend(() =>
                failWrites && name === BINDING_SECRET
                  ? Effect.die(new Error("the disk failed partway"))
                  : real.set(name, value),
              ),
            remove: (name) =>
              Effect.suspend(() =>
                failWrites && name === BINDING_SECRET
                  ? Effect.die(new Error("the disk failed partway"))
                  : real.remove(name),
              ),
          }),
        }),
      ),
    );
  }),
);

// ── Follow-up to #96: writes that stall, expiry, late relay renewals ─────────────────────────────

/** A store whose binding writes, while `stall` holds, land on disk and then never return. */
const stallingWrites = (state: {
  stall: boolean;
  readonly stalled: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
}) => ({
  secrets: (real: ServerSecretStore.ServerSecretStore["Service"]) => ({
    ...real,
    set: (name: string, value: Uint8Array) =>
      Effect.suspend(() =>
        state.stall && name === BINDING_SECRET
          ? real
              .set(name, value)
              .pipe(
                Effect.andThen(Deferred.succeed(state.stalled, undefined)),
                Effect.andThen(Deferred.await(state.release)),
              )
          : real.set(name, value),
      ),
  }),
});

it.effect(
  "a write for another account tells listeners before it starts, so a stall hides nothing",
  () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      const state = {
        stall: false,
        stalled: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      yield* Effect.gen(function* () {
        const binding = yield* KevBinding.KevBinding;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
        yield* binding.bind(idToken("person-a"));
        const told: Array<KevBinding.AccountChange> = [];
        yield* binding.onAccountChange((change) => Effect.sync(() => void told.push(change)));
        // B's binding replaces A's on disk, then the store's last call never returns.
        state.stall = true;
        const writing = yield* Effect.forkChild(binding.bind(idToken("person-b")));
        yield* Deferred.await(state.stalled);
        assert.deepStrictEqual(told, ["unknown"], "A's lease was left standing through the write");
        yield* Deferred.succeed(state.release, undefined);
        yield* Fiber.join(writing);
        assert.deepStrictEqual(told, ["unknown", yield* binding.account]);
      }).pipe(
        Effect.scoped,
        Effect.provide(harness(sent, bound, boundByRelay, stallingWrites(state))),
      );
    }),
);

it.effect("a change of TruSphere's URL is told at once, even while a write stalls", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    const state = {
      stall: false,
      stalled: yield* Deferred.make<void>(),
      release: yield* Deferred.make<void>(),
    };
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const settings = yield* ServerSettingsService.ServerSettingsService;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      const told: Array<KevBinding.AccountChange> = [];
      const heard = yield* Deferred.make<void>();
      yield* binding.onAccountChange((change) =>
        Effect.sync(() => void told.push(change)).pipe(
          Effect.andThen(change === "unknown" ? Deferred.succeed(heard, undefined) : Effect.void),
        ),
      );
      // A renewal for the same person stalls on disk; it is not an account change.
      yield* TestClock.adjust("28 days");
      state.stall = true;
      const signing = yield* Effect.forkChild(
        binding.authorize({ endpoint: `${BASE}/x`, body: new Uint8Array(), bot: "b" }),
      );
      yield* Deferred.await(state.stalled);
      assert.deepStrictEqual(told, [], "a same-account renewal was told as a change");
      yield* settings.updateSettings({ teamRelayTruSphereUrl: "https://other.example.test" });
      const reached = yield* TestClock.withLive(
        Effect.timeoutOption(Deferred.await(heard), "10 seconds"),
      );
      assert.isTrue(Option.isSome(reached), "the URL change waited behind the stalled write");
      yield* Deferred.succeed(state.release, undefined);
      assert.isTrue(Option.isNone(yield* Fiber.join(signing)), "signed for another TruSphere");
    }).pipe(
      Effect.scoped,
      Effect.provide(harness(sent, numbered(), boundByRelay, stallingWrites(state))),
    );
  }),
);

/**
 * Runs `effect` with a clock that reports each wait as it begins, and `drive(fiber)` passes each one
 * then, until `fiber` ends: reads between the waits do real file I/O, so no fixed clock step fits.
 */
const withDrivenClock = <A, E, R>(
  effect: (
    drive: (fiber: Fiber.Fiber<unknown, unknown>) => Effect.Effect<void>,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith(Effect.succeed);
    const started = yield* Queue.unbounded<Duration.Duration>();
    const clock: Clock.Clock = {
      ...testClock,
      sleep: (duration) =>
        Queue.offer(started, duration).pipe(Effect.andThen(testClock.sleep(duration))),
    };
    const drive = (fiber: Fiber.Fiber<unknown, unknown>) =>
      Effect.gen(function* () {
        while (true) {
          const next = yield* Effect.raceFirst(
            Queue.take(started).pipe(Effect.asSome),
            Fiber.await(fiber).pipe(Effect.as(Option.none<Duration.Duration>())),
          );
          if (Option.isNone(next)) return;
          yield* TestClock.adjust(next.value);
        }
      });
    return yield* effect(drive).pipe(Effect.provideService(Clock.Clock, clock));
  });

it.effect("a write cut short keeps the binding unreadable until the store's call settles", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    const state = {
      stall: false,
      stalled: yield* Deferred.make<void>(),
      release: yield* Deferred.make<void>(),
    };
    yield* withDrivenClock((drive) =>
      Effect.gen(function* () {
        const binding = yield* KevBinding.KevBinding;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
        yield* binding.bind(idToken("person-a"));
        state.stall = true;
        const writing = yield* Effect.forkChild(binding.bind(idToken("person-b")));
        yield* Deferred.await(state.stalled);
        // The caller gives up; the store's call goes on, as Node's does.
        yield* Fiber.interrupt(writing);
        const reading = yield* Effect.forkChild(Effect.exit(binding.snapshot));
        yield* drive(reading);
        assert.isTrue(
          Exit.isFailure(yield* Fiber.join(reading)),
          "read a binding still being written",
        );
        // A later write waits for it, then goes ahead.
        const forgetting = yield* Effect.forkChild(binding.forget());
        yield* Deferred.succeed(state.release, undefined);
        yield* Fiber.join(forgetting);
        assert.isTrue(Option.isNone(yield* binding.account));
      }).pipe(
        Effect.scoped,
        Effect.provide(harness(sent, bound, boundByRelay, stallingWrites(state))),
      ),
    );
  }),
);

it.effect("reports when the binding runs out, so its authorization can end with it", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      assert.isNull((yield* binding.snapshot).expiresAt);
      const outcome = yield* binding.bind(idToken("person-a"));
      assert.strictEqual(
        (yield* binding.snapshot).expiresAt,
        outcome._tag === "bound" ? outcome.expiresAt : -1,
      );
    }).pipe(Effect.provide(harness(sent)));
  }),
);

it.effect("an automatic relay renewal never overwrites a binding made while it attested", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      const due = yield* binding.needsRelayBind;
      assert.isTrue(Option.isSome(due));
      // Person B signs in with Google while the relay is attesting for the renewal.
      const outcome = yield* binding.bindRelay(
        () => binding.bind(idToken("person-b")).pipe(Effect.as(ATTESTATION)),
        Option.getOrThrow(due),
      );
      assert.strictEqual(outcome._tag, "superseded");
      assert.strictEqual((yield* binding.status).source, "google", "the relay renewal replaced B");
    }).pipe(Effect.provide(harness(sent)));
  }),
);

it.effect("a dead-credential answer forgets only the binding the request was signed with", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      const signedAsA = Option.getOrThrow(
        yield* binding.authorize({ endpoint: `${BASE}/x`, body: new Uint8Array(), bot: "b" }),
      );
      // B binds before A's request is refused as dead.
      yield* binding.bind(idToken("person-b"));
      const personB = yield* binding.account;
      yield* binding.forget(signedAsA);
      assert.deepStrictEqual(yield* binding.account, personB, "A's refusal removed B's binding");
      // A refusal of B's own request still forgets it.
      const signedAsB = Option.getOrThrow(
        yield* binding.authorize({ endpoint: `${BASE}/x`, body: new Uint8Array(), bot: "b" }),
      );
      yield* binding.forget(signedAsB);
      assert.isTrue(Option.isNone(yield* binding.account));
    }).pipe(Effect.provide(harness(sent, numbered())));
  }),
);

// ── Review round 1 ──────────────────────────────────────────────────────────────────────────────

it.effect("a dead answer to a request signed before a stalled rebind is told at once", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    const state = {
      stall: false,
      stalled: yield* Deferred.make<void>(),
      release: yield* Deferred.make<void>(),
    };
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      const signed = Option.getOrThrow(
        yield* binding.authorize({ endpoint: `${BASE}/x`, body: new Uint8Array(), bot: "b" }),
      );
      const told: Array<KevBinding.AccountChange> = [];
      yield* binding.onAccountChange((change) => Effect.sync(() => void told.push(change)));
      // The same person binds again, and the store stalls before the write settles.
      state.stall = true;
      const rebinding = yield* Effect.forkChild(binding.bind(idToken("person-a")));
      yield* Deferred.await(state.stalled);
      assert.deepStrictEqual(told, []);
      // TruSphere calls the old token dead while the rebind is unresolved.
      const forgetting = yield* Effect.forkChild(binding.forget(signed), {
        startImmediately: true,
      });
      assert.deepStrictEqual(told, ["unknown"], "the revoked token's lease waited on the write");
      yield* Deferred.succeed(state.release, undefined);
      yield* Fiber.join(rebinding);
      yield* Fiber.join(forgetting);
      // The rebind's new token stays: the removal was only for the refused one.
      const now = yield* binding.authorize({
        endpoint: `${BASE}/x`,
        body: new Uint8Array(),
        bot: "b",
      });
      assert.strictEqual(Option.getOrThrow(now)["x-kev-binding"], "binding-2");
    }).pipe(
      Effect.scoped,
      Effect.provide(harness(sent, numbered(), boundByRelay, stallingWrites(state))),
    );
  }),
);

it.effect("a dead answer forgets the token a failed replacement left on disk", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    let failWrites = false;
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      const signed = Option.getOrThrow(
        yield* binding.authorize({ endpoint: `${BASE}/x`, body: new Uint8Array(), bot: "b" }),
      );
      // A replacement fails before anything lands: the generation moves on, A's token stays.
      failWrites = true;
      yield* binding.bind(idToken("person-b"));
      failWrites = false;
      yield* binding.forget(signed);
      assert.isTrue(Option.isNone(yield* binding.account), "the refused token was kept");
    }).pipe(
      Effect.provide(
        harness(sent, numbered(), boundByRelay, {
          secrets: (real) => ({
            ...real,
            set: (name, value) =>
              Effect.suspend(() =>
                failWrites && name === BINDING_SECRET
                  ? Effect.die(new Error("the disk refused the write"))
                  : real.set(name, value),
              ),
          }),
        }),
      ),
    );
  }),
);

it.effect("no automatic relay bind while the binding cannot be read", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    let failReads = false;
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      failReads = true;
      assert.isTrue(
        Option.isNone(yield* binding.needsRelayBind),
        "a relay bind was due over a binding that could not be read",
      );
    }).pipe(
      Effect.provide(
        harness(sent, bound, boundByRelay, {
          secrets: (real) => ({
            ...real,
            get: (name) =>
              Effect.suspend(() =>
                failReads && name === BINDING_SECRET
                  ? Effect.fail(
                      new ServerSecretStore.SecretStoreReadError({
                        resource: `secret ${name}`,
                        cause: new Error("busy"),
                      }),
                    )
                  : real.get(name),
              ),
          }),
        }),
      ),
    );
  }),
);

// ── Review round 2: tell first, wait only so long ───────────────────────────────────────────────

/** `WRITE_WAIT`, the bound on every wait a binding write makes. */
const WRITE_WAIT_MILLIS = 5_000;
/** TeamRelay's bounds on one relay-trust bind, and on waiting for the one before it. */
const RELAY_TRUST_WAIT_MILLIS = 45_000;
const RELAY_TRUST_LOCK_WAIT_MILLIS = 60_000;
const BOUNDS = new Set([WRITE_WAIT_MILLIS, RELAY_TRUST_WAIT_MILLIS, RELAY_TRUST_LOCK_WAIT_MILLIS]);

/**
 * Runs `effect` with a clock that reports each bounded wait (`BOUNDS`) as it begins. `bounded(run)`
 * forks `run`, passes each such wait at its deadline until it ends, and gives its exit with how much
 * clock time it took; None when it has not ended after 10 s of real time.
 */
const withWriteWaits = <A, E, R>(
  effect: (
    bounded: <B, F>(
      run: Effect.Effect<B, F>,
    ) => Effect.Effect<Option.Option<{ readonly took: number; readonly exit: Exit.Exit<B, F> }>>,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith(Effect.succeed);
    const deadlines = yield* Queue.unbounded<number>();
    const clock: Clock.Clock = {
      ...testClock,
      sleep: (duration) =>
        Effect.suspend(() =>
          BOUNDS.has(Duration.toMillis(duration))
            ? Queue.offer(
                deadlines,
                testClock.currentTimeMillisUnsafe() + Duration.toMillis(duration),
              )
            : Effect.void,
        ).pipe(Effect.andThen(testClock.sleep(duration))),
    };
    const bounded = <B, F>(run: Effect.Effect<B, F>) =>
      Effect.gen(function* () {
        // Waits begun before `run` are not its own.
        yield* Queue.clear(deadlines);
        const start = testClock.currentTimeMillisUnsafe();
        const fiber = yield* Effect.forkChild(run);
        // The soonest first: one step past a later deadline would also pass those before it.
        const pending: Array<number> = [];
        while (true) {
          if (pending.length === 0) {
            const next = yield* Effect.raceFirst(
              Queue.take(deadlines).pipe(Effect.asSome),
              Fiber.await(fiber).pipe(Effect.as(Option.none<number>())),
            );
            if (Option.isNone(next)) {
              const took = testClock.currentTimeMillisUnsafe() - start;
              return { took, exit: yield* Fiber.await(fiber) };
            }
            pending.push(next.value);
          }
          pending.push(...(yield* Queue.clear(deadlines)));
          pending.sort((left, right) => right - left);
          const soonest = pending.pop() ?? 0;
          if (soonest > testClock.currentTimeMillisUnsafe()) yield* testClock.setTime(soonest);
          if (fiber.pollUnsafe() !== undefined) pending.length = 0;
        }
      }).pipe(Effect.asSome, (driven) =>
        Effect.raceFirst(
          driven,
          testClock
            .withLive(Effect.sleep("10 seconds"))
            .pipe(Effect.as(Option.none<{ took: number; exit: Exit.Exit<B, F> }>())),
        ),
      );
    return yield* effect(bounded).pipe(Effect.provideService(Clock.Clock, clock));
  });

interface Told {
  readonly change: KevBinding.AccountChange;
  readonly expiresAt: number | null;
}

/** The secret store in memory: every call settles at once, so a driven clock never outruns one. */
const inMemory = (
  real: ServerSecretStore.ServerSecretStore["Service"],
): ServerSecretStore.ServerSecretStore["Service"] => {
  const saved = new Map<string, Uint8Array>();
  return {
    ...real,
    get: (name) => Effect.sync(() => Option.fromNullishOr(saved.get(name))),
    set: (name, value) => Effect.sync(() => void saved.set(name, value)),
    remove: (name) => Effect.sync(() => void saved.delete(name)),
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const existing = saved.get(name) ?? sha256(new TextEncoder().encode(`${name}:${bytes}`));
        saved.set(name, existing);
        return existing;
      }),
  };
};

/**
 * A store whose binding reads and writes, and the relay key's removal, never return while `stall`
 * holds. With `failRead`, the next binding read fails once, as a disk that errs for a moment.
 */
const stallingStore = (state: {
  stall: boolean;
  atStall: ReadonlyArray<Told> | null;
  readonly told: ReadonlyArray<Told>;
  failRead?: boolean;
  /** "key": only the relay key's removal stalls. */
  only?: "key";
  readonly stalled?: Deferred.Deferred<void>;
}) => ({
  secrets: (
    real: ServerSecretStore.ServerSecretStore["Service"],
  ): ServerSecretStore.ServerSecretStore["Service"] => {
    const gated = <A, E>(stalls: boolean, call: Effect.Effect<A, E>) =>
      Effect.suspend(() =>
        state.stall && stalls
          ? Effect.sync(() => void (state.atStall ??= [...state.told])).pipe(
              Effect.andThen(
                state.stalled === undefined
                  ? Effect.void
                  : Deferred.succeed(state.stalled, undefined),
              ),
              Effect.andThen(Effect.never),
            )
          : call,
      );
    const binding = (name: string) => name === BINDING_SECRET && state.only !== "key";
    return {
      ...real,
      get: (name) =>
        Effect.suspend(() => {
          if (state.failRead !== true || name !== BINDING_SECRET)
            return gated(binding(name), real.get(name));
          state.failRead = false;
          return Effect.fail(
            new ServerSecretStore.SecretStoreReadError({
              resource: `secret ${name}`,
              cause: new Error("the disk erred for a moment"),
            }),
          );
        }),
      set: (name, value) => gated(binding(name), real.set(name, value)),
      remove: (name) => gated(binding(name) || name === TEAM_RELAY_KEY_SECRET, real.remove(name)),
    };
  },
});

const expiringIn = (seconds: number, token: string) => () =>
  Response.json({ success: true, data: { bindingToken: token, expiresIn: seconds } });

const revoked = () =>
  Response.json({ success: false, code: "KEV_BINDING_REVOKED" }, { status: 401 });

it.effect("a write that never settles holds a later Connect no longer than its bound", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    const state = {
      stall: false,
      stalled: yield* Deferred.make<void>(),
      release: yield* Deferred.make<void>(),
    };
    yield* withWriteWaits((bounded) =>
      Effect.gen(function* () {
        const binding = yield* KevBinding.KevBinding;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
        yield* binding.bind(idToken("person-a"));
        // B's binding lands, then the store's last call never returns.
        state.stall = true;
        yield* Effect.forkChild(binding.bind(idToken("person-b")));
        yield* Deferred.await(state.stalled);
        const told: Array<KevBinding.AccountChange> = [];
        yield* binding.onAccountChange((change) => Effect.sync(() => void told.push(change)));
        const connecting = yield* bounded(binding.bind(idToken("person-c")));
        assert.isTrue(Option.isSome(connecting), "the next Connect waited on the stalled write");
        const { took, exit } = Option.getOrThrow(connecting);
        assert.isAtMost(took, WRITE_WAIT_MILLIS);
        assert.isTrue(Exit.isSuccess(exit) && exit.value._tag === "failed");
        assert.deepStrictEqual(told, ["unknown"]);
        // Still fail closed: nothing reads the binding while B's write is unsettled.
        const reading = yield* bounded(binding.snapshot);
        assert.isTrue(Exit.isFailure(Option.getOrThrow(reading).exit));
      }).pipe(
        Effect.ensuring(Deferred.succeed(state.release, undefined)),
        Effect.scoped,
        Effect.provide(harness(sent, numbered(), boundByRelay, stallingWrites(state))),
      ),
    );
  }),
);

it.effect("a same-account binding that runs out sooner is told before it is written", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    let reply: () => Response = bound;
    const state = {
      stall: false,
      stalled: yield* Deferred.make<void>(),
      release: yield* Deferred.make<void>(),
    };
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      const personA = yield* binding.account;
      const told: Array<Told> = [];
      yield* binding.onAccountChange((change, expiresAt) =>
        Effect.sync(() => void told.push({ change, expiresAt })),
      );
      // The same person binds again with 30 s left; it lands, then the store's chmod stalls.
      reply = expiringIn(30, "binding-short");
      state.stall = true;
      const now = yield* Clock.currentTimeMillis;
      const rebinding = yield* Effect.forkChild(binding.bind(idToken("person-a")));
      yield* Deferred.await(state.stalled);
      assert.deepStrictEqual(
        told,
        [{ change: personA, expiresAt: now + 30_000 }],
        "the sooner expiry waited for the write to return",
      );
      yield* Deferred.succeed(state.release, undefined);
      yield* Fiber.join(rebinding);
    }).pipe(
      Effect.scoped,
      Effect.provide(harness(sent, () => reply(), boundByRelay, stallingWrites(state))),
    );
  }),
);

it.effect("a dead renewal during a stalled same-account rebind is told at once", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    const issue = numbered();
    let reply: () => Response = issue;
    const state = {
      stall: false,
      stalled: yield* Deferred.make<void>(),
      release: yield* Deferred.make<void>(),
    };
    let beforeReply: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<void> = () =>
      Effect.void;
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      const heard = yield* Deferred.make<void>();
      yield* binding.onAccountChange((change) =>
        change === "unknown" ? Deferred.succeed(heard, undefined).pipe(Effect.asVoid) : Effect.void,
      );
      yield* TestClock.adjust("28 days");
      // As the renewal is asked, the same person binds again and that write stalls on disk; then
      // TruSphere calls the renewed token revoked.
      let once = true;
      beforeReply = (request) =>
        request.headers["x-kev-binding"] !== undefined && once
          ? Effect.suspend(() => {
              once = false;
              state.stall = true;
              return Effect.forkDetach(binding.bind(idToken("person-a"))).pipe(
                Effect.andThen(Deferred.await(state.stalled)),
                Effect.andThen(Effect.sync(() => void (reply = revoked))),
              );
            })
          : Effect.void;
      const signing = yield* Effect.forkChild(
        binding.authorize({ endpoint: `${BASE}/x`, body: new Uint8Array(), bot: "b" }),
      );
      const reached = yield* TestClock.withLive(
        Effect.timeoutOption(Deferred.await(heard), "10 seconds"),
      );
      assert.isTrue(Option.isSome(reached), "the dead renewal waited behind the stalled rebind");
      yield* Deferred.succeed(state.release, undefined);
      // The rebind's token stays; only the refused one would have been removed.
      assert.strictEqual(
        Option.getOrThrow(yield* Fiber.join(signing))["x-kev-binding"],
        "binding-2",
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        harness(sent, () => reply(), boundByRelay, {
          ...stallingWrites(state),
          beforeBindReply: (request) => beforeReply(request),
        }),
      ),
    );
  }),
);

it.effect("a dead renewal after a failed replacement signs nothing with the refused token", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    let reply: () => Response = numbered();
    let failWrites = false;
    let beforeReply: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<void> = () =>
      Effect.void;
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      yield* TestClock.adjust("28 days");
      // As the renewal is asked, a rebind fails before anything lands; then TruSphere calls the
      // token revoked.
      let once = true;
      beforeReply = (request) =>
        request.headers["x-kev-binding"] !== undefined && once
          ? Effect.suspend(() => {
              once = false;
              failWrites = true;
              return binding.bind(idToken("person-a")).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    failWrites = false;
                    reply = revoked;
                  }),
                ),
              );
            })
          : Effect.void;
      const headers = yield* binding.authorize({
        endpoint: `${BASE}/x`,
        body: new Uint8Array(),
        bot: "b",
      });
      assert.isTrue(Option.isNone(headers), "signed with the token TruSphere refused");
      assert.isTrue(Option.isNone(yield* binding.account));
    }).pipe(
      Effect.provide(
        harness(sent, () => reply(), boundByRelay, {
          beforeBindReply: (request) => beforeReply(request),
          secrets: (real) => ({
            ...real,
            set: (name, value) =>
              Effect.suspend(() =>
                failWrites && name === BINDING_SECRET
                  ? Effect.die(new Error("the disk refused the write"))
                  : real.set(name, value),
              ),
          }),
        }),
      ),
    );
  }),
);

it.effect("a refusal of the current token is told at once and outlives its caller", () =>
  Effect.gen(function* () {
    const sent: Array<Sent> = [];
    let stallReads = false;
    const stalled = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      const sign = binding
        .authorize({ endpoint: `${BASE}/x`, body: new Uint8Array(), bot: "b" })
        .pipe(Effect.map(Option.getOrThrow));
      yield* binding.bind(idToken("person-a"));
      const signedAsA = yield* sign;
      yield* binding.bind(idToken("person-b"));
      const signedAsB = yield* sign;
      const told: Array<KevBinding.AccountChange> = [];
      yield* binding.onAccountChange((change) => Effect.sync(() => void told.push(change)));
      // A's late refusal comes while reads of the binding hang.
      stallReads = true;
      const stale = yield* Effect.forkChild(binding.forget(signedAsA));
      yield* Effect.raceFirst(Deferred.await(stalled), Fiber.await(stale));
      // Then B's own token is refused, and its caller gives up.
      const current = yield* Effect.forkChild(binding.forget(signedAsB), {
        startImmediately: true,
      });
      assert.deepStrictEqual(told, ["unknown"], "the refusal of the current token waited");
      yield* Fiber.interrupt(current);
      stallReads = false;
      yield* Deferred.succeed(release, undefined);
      assert.isTrue(Option.isNone(yield* binding.account), "the refusal was lost with its caller");
    }).pipe(
      Effect.ensuring(Deferred.succeed(release, undefined)),
      Effect.scoped,
      Effect.provide(
        harness(sent, numbered(), boundByRelay, {
          secrets: (real) => ({
            ...real,
            get: (name) =>
              Effect.suspend(() =>
                stallReads && name === BINDING_SECRET
                  ? Deferred.succeed(stalled, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.andThen(real.get(name)),
                    )
                  : real.get(name),
              ),
          }),
        }),
      ),
    );
  }),
);

// ── Review round 3: key rotation as a write, refused tokens, deadlines ───────────────────────────

it.effect("a key rotation cut short keeps the binding unreadable until the old key is gone", () =>
  Effect.gen(function* () {
    let stallKey = false;
    const removing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const landed = yield* Deferred.make<void>();
    yield* withWriteWaits((bounded) =>
      Effect.gen(function* () {
        const binding = yield* KevBinding.KevBinding;
        const relay = yield* TeamRelay.TeamRelay;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
        yield* binding.bind(idToken("person-a"));
        const told: Array<KevBinding.AccountChange> = [];
        yield* binding.onAccountChange((change) =>
          Effect.sync(() => void told.push(change)).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                told.length < 3 ? Effect.void : Deferred.succeed(landed, undefined),
              ),
            ),
          ),
        );
        // Node's removal of the old key is pending when the rotation's caller gives up.
        stallKey = true;
        const rotating = yield* Effect.forkChild(relay.rotateKey);
        yield* Deferred.await(removing);
        yield* Fiber.interrupt(rotating);
        const reading = yield* bounded(binding.snapshot);
        assert.isTrue(
          Exit.isFailure(Option.getOrThrow(reading).exit),
          "read the binding while the old key's removal was pending",
        );
        // Told as it began, and again as it passed its deadline unsettled.
        assert.deepStrictEqual(told, ["unknown", "unknown"]);
        // The removal lands: told again, as it settles.
        yield* Deferred.succeed(release, undefined);
        const settled = yield* TestClock.withLive(
          Effect.timeoutOption(Deferred.await(landed), "10 seconds"),
        );
        assert.isTrue(Option.isSome(settled), "the removal landed untold");
        assert.deepStrictEqual(told, ["unknown", "unknown", "unknown"]);
        assert.isTrue(Option.isNone(yield* binding.account));
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        Effect.scoped,
        Effect.provide(
          harness([], numbered(), boundByRelay, {
            secrets: (real) => ({
              ...real,
              remove: (name) =>
                Effect.suspend(() =>
                  stallKey && name === TEAM_RELAY_KEY_SECRET
                    ? Deferred.succeed(removing, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                        Effect.andThen(real.remove(name)),
                      )
                    : real.remove(name),
                ),
            }),
          }),
        ),
      ),
    );
  }),
);

it.effect("a dead renewal whose token check fails once signs nothing with the refused token", () =>
  Effect.gen(function* () {
    let reply: () => Response = numbered();
    const state = { stall: false, atStall: null, told: [], failRead: false };
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      yield* TestClock.adjust("28 days");
      reply = revoked;
      const sign = binding.authorize({ endpoint: `${BASE}/x`, body: new Uint8Array(), bot: "b" });
      // TruSphere calls the renewed token revoked; the check of the stored token then errs once.
      const first = yield* sign;
      const again = yield* sign;
      assert.isTrue(
        Option.isNone(first) && Option.isNone(again),
        "signed with the token TruSphere refused",
      );
      assert.isTrue(Option.isNone(yield* binding.account));
    }).pipe(
      Effect.provide(
        harness([], () => reply(), boundByRelay, {
          ...stallingStore(state),
          beforeBindReply: (request) =>
            Effect.sync(() => {
              if (request.headers["x-kev-binding"] !== undefined) state.failRead = true;
            }),
        }),
      ),
    );
  }),
);

it.effect("a same-account write that passes its deadline is told as unknown", () =>
  Effect.gen(function* () {
    const state = { stall: false, atStall: null as ReadonlyArray<Told> | null, told: [] as Told[] };
    yield* withWriteWaits((bounded) =>
      Effect.gen(function* () {
        const binding = yield* KevBinding.KevBinding;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
        yield* binding.bind(idToken("person-a"));
        // The same person binds again a second later, so the new binding runs out later.
        yield* TestClock.adjust("1 second");
        yield* binding.onAccountChange((change, expiresAt) =>
          Effect.sync(() => void state.told.push({ change, expiresAt })),
        );
        state.stall = true;
        const rebinding = yield* bounded(binding.bind(idToken("person-a")));
        const { took, exit } = Option.getOrThrow(rebinding);
        assert.isAtMost(took, WRITE_WAIT_MILLIS);
        assert.isTrue(Exit.isSuccess(exit) && exit.value._tag === "failed");
        assert.deepStrictEqual(state.atStall, []);
        assert.deepStrictEqual(
          state.told.map(({ change }) => change),
          ["unknown"],
          "the write passed its deadline untold",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(harness([], numbered(), boundByRelay, stallingStore(state))),
      ),
    );
  }),
);

interface Context {
  readonly binding: KevBinding.KevBinding["Service"];
  readonly settings: ServerSettingsService.ServerSettingsService["Service"];
  readonly relay: TeamRelay.TeamRelay["Service"];
  /** The headers of the last request `setup` signed. */
  signed: Readonly<Record<string, string>>;
  /** The generation `needsRelayBind` judged a relay bind due at. */
  due: number;
  reply: () => Response;
  /** Done when the store first hangs. */
  readonly stalled: Deferred.Deferred<void>;
}

const signOnce = ({ binding }: Context) =>
  binding.authorize({ endpoint: `${BASE}/x`, body: new Uint8Array(), bot: "b" });

/**
 * Every way the binding is changed, shortened or made void, from `setup`. The store's binding calls
 * and key removal hang from `act` or the renewal's request (`renewal`), or only the key removal
 * (`only`); `failRead` fails the renewal's next read once. `bound` limits the caller.
 */
const ENTRY_POINTS: ReadonlyArray<{
  readonly name: string;
  readonly setup: (context: Context) => Effect.Effect<void>;
  readonly stallAt?: "renewal";
  readonly failRead?: boolean;
  readonly only?: "key";
  readonly act: (context: Context) => Effect.Effect<unknown, ServerSettingsError>;
  readonly bound?: number;
  readonly told?: string;
  readonly check?: { readonly expect: string; readonly of: (result: unknown) => string };
}> = [
  {
    name: "Connect as another person",
    setup: ({ binding }) => Effect.asVoid(binding.bind(idToken("person-a"))),
    act: ({ binding }) => binding.bind(idToken("person-b")),
  },
  {
    name: "Connect as the same person, running out sooner",
    setup: (context) =>
      context.binding
        .bind(idToken("person-a"))
        .pipe(
          Effect.andThen(Effect.sync(() => void (context.reply = expiringIn(60, "binding-short")))),
        ),
    act: ({ binding }) => binding.bind(idToken("person-a")),
    told: "a sooner expiry",
  },
  {
    name: "Connect as the same person, running out later",
    setup: ({ binding }) =>
      binding.bind(idToken("person-a")).pipe(Effect.andThen(TestClock.adjust("1 second"))),
    act: ({ binding }) => binding.bind(idToken("person-a")),
    told: "nothing",
  },
  {
    name: "relay trust from a click",
    setup: ({ binding }) => Effect.asVoid(binding.bind(idToken("person-a"))),
    act: ({ binding }) => binding.bindRelay(() => Effect.succeed(ATTESTATION)),
  },
  {
    name: "automatic relay renewal",
    setup: (context) =>
      context.binding.needsRelayBind.pipe(
        Effect.map((due) => void (context.due = Option.getOrThrow(due))),
      ),
    act: ({ binding, due }) => binding.bindRelay(() => Effect.succeed(ATTESTATION), due),
  },
  {
    name: "automatic relay renewal stalled on its read, then Connect",
    setup: () => Effect.void,
    act: ({ relay, stalled }) =>
      Effect.forkChild(relay.renewTruSphereRelayTrust).pipe(
        Effect.andThen(Deferred.await(stalled)),
        Effect.andThen(Effect.exit(relay.connectTruSphere)),
      ),
    bound: RELAY_TRUST_LOCK_WAIT_MILLIS + WRITE_WAIT_MILLIS,
    told: "nothing",
  },
  {
    name: "Google renewal running out sooner",
    setup: (context) =>
      context.binding
        .bind(idToken("person-a"))
        .pipe(
          Effect.andThen(TestClock.adjust("28 days")),
          Effect.andThen(Effect.sync(() => void (context.reply = expiringIn(60, "binding-short")))),
        ),
    stallAt: "renewal",
    act: signOnce,
    told: "a sooner expiry",
  },
  {
    name: "dead Google renewal",
    setup: (context) =>
      context.binding
        .bind(idToken("person-a"))
        .pipe(
          Effect.andThen(TestClock.adjust("28 days")),
          Effect.andThen(Effect.sync(() => void (context.reply = revoked))),
        ),
    stallAt: "renewal",
    act: signOnce,
  },
  {
    name: "dead Google renewal, its token check failing once",
    setup: (context) =>
      context.binding
        .bind(idToken("person-a"))
        .pipe(
          Effect.andThen(TestClock.adjust("28 days")),
          Effect.andThen(Effect.sync(() => void (context.reply = revoked))),
        ),
    failRead: true,
    act: (context) => Effect.all([signOnce(context), signOnce(context)]),
    check: {
      expect: "signs nothing",
      of: (result) =>
        (result as ReadonlyArray<Option.Option<unknown>>).every(Option.isNone)
          ? "signs nothing"
          : "signed with the refused token",
    },
  },
  {
    name: "forget",
    setup: ({ binding }) => Effect.asVoid(binding.bind(idToken("person-a"))),
    act: ({ binding }) => binding.forget(),
  },
  {
    name: "refusal of the current token",
    setup: (context) =>
      context.binding.bind(idToken("person-a")).pipe(
        Effect.andThen(signOnce(context)),
        Effect.map((headers) => void (context.signed = Option.getOrThrow(headers))),
      ),
    act: ({ binding, signed }) => binding.forget(signed),
  },
  {
    name: "TruSphere URL change",
    setup: ({ binding }) => Effect.asVoid(binding.bind(idToken("person-a"))),
    act: ({ settings }) =>
      settings.updateSettings({ teamRelayTruSphereUrl: "https://other.example.test" }),
  },
  {
    name: "relay key rotation",
    setup: ({ binding }) => Effect.asVoid(binding.bind(idToken("person-a"))),
    act: ({ relay }) => Effect.exit(relay.rotateKey),
  },
  {
    name: "relay key rotation, its caller cancelled while the removal is pending",
    setup: ({ binding }) => Effect.asVoid(binding.bind(idToken("person-a"))),
    act: ({ relay, binding, stalled }) =>
      Effect.forkChild(relay.rotateKey).pipe(
        Effect.tap(() => Deferred.await(stalled)),
        Effect.flatMap(Fiber.interrupt),
        Effect.andThen(Effect.exit(binding.snapshot)),
      ),
    only: "key",
    bound: 3 * WRITE_WAIT_MILLIS,
    check: {
      expect: "unreadable",
      of: (result) =>
        Exit.isExit(result) && Exit.isFailure(result) ? "unreadable" : "read the old key's binding",
    },
  },
];

it.effect("every change of the binding is told before it can block, and returns in its bound", () =>
  Effect.gen(function* () {
    const walked: Array<Record<string, string>> = [];
    for (const entry of ENTRY_POINTS) {
      const state = {
        stall: false,
        atStall: null as ReadonlyArray<Told> | null,
        told: [] as Told[],
        failRead: false,
        ...(entry.only === undefined ? {} : { only: entry.only }),
        stalled: yield* Deferred.make<void>(),
      };
      const context = { reply: numbered(), stalled: state.stalled } as Context;
      const heard = yield* Deferred.make<void>();
      const result = yield* withWriteWaits((bounded) =>
        Effect.gen(function* () {
          const binding = yield* KevBinding.KevBinding;
          const settings = yield* ServerSettingsService.ServerSettingsService;
          const relay = yield* TeamRelay.TeamRelay;
          const secrets = yield* ServerSecretStore.ServerSecretStore;
          yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
          Object.assign(context, { binding, settings, relay });
          yield* entry.setup(context);
          yield* binding.onAccountChange((change, expiresAt) =>
            Effect.sync(() => void state.told.push({ change, expiresAt })).pipe(
              Effect.andThen(Deferred.succeed(heard, undefined)),
            ),
          );
          if (entry.stallAt === undefined && entry.failRead !== true) state.stall = true;
          const ran = yield* bounded(
            Effect.suspend(() => entry.act(context)).pipe(
              // The URL change is told by the settings watch, on its own fiber.
              Effect.tap(() => Deferred.await(heard)),
            ),
          );
          return { ran, first: state.atStall ?? state.told, last: state.told.at(-1) };
        }).pipe(
          Effect.scoped,
          Effect.provide(
            harness([], () => context.reply(), boundByRelay, {
              secrets: (real) => stallingStore(state).secrets(inMemory(real)),
              beforeBindReply: (request) =>
                Effect.sync(() => {
                  if (request.headers["x-kev-binding"] === undefined) return;
                  if (entry.stallAt === "renewal") state.stall = true;
                  if (entry.failRead === true) state.failRead = true;
                }),
            }),
          ),
        ),
      );
      const words = (told: Told | undefined) =>
        told === undefined
          ? "nothing"
          : told.change === "unknown"
            ? "unknown"
            : told.expiresAt === null
              ? "an account"
              : "a sooner expiry";
      const bound = entry.bound ?? WRITE_WAIT_MILLIS;
      const check = entry.check;
      walked.push({
        name: entry.name,
        told: words(result.first[0]),
        byReturn: words(result.last),
        took: Option.match(result.ran, {
          onNone: () => "never returned",
          onSome: ({ took }) => (took <= bound ? "within its bound" : `${took} ms`),
        }),
        ...(check === undefined
          ? {}
          : {
              shows: Option.match(result.ran, {
                onNone: () => "nothing",
                onSome: ({ exit }) => (Exit.isSuccess(exit) ? check.of(exit.value) : "a failure"),
              }),
            }),
      });
    }
    assert.deepStrictEqual(
      walked,
      ENTRY_POINTS.map(({ name, told, check }) => ({
        name,
        told: told ?? "unknown",
        byReturn: "unknown",
        took: "within its bound",
        ...(check === undefined ? {} : { shows: check.expect }),
      })),
    );
  }),
);

// ── Final pass ──────────────────────────────────────────────────────────────────────────────────

it.effect("a same-account write that stalls after a failed one is told as unknown again", () =>
  Effect.gen(function* () {
    const gate = { failSet: false, stall: false };
    yield* withWriteWaits((bounded) =>
      Effect.gen(function* () {
        const binding = yield* KevBinding.KevBinding;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
        yield* binding.bind(idToken("person-a"));
        const told: Array<KevBinding.AccountChange> = [];
        yield* binding.onAccountChange((change) => Effect.sync(() => void told.push(change)));
        // A write fails, and is told as unknown.
        yield* TestClock.adjust("1 second");
        gate.failSet = true;
        yield* binding.bind(idToken("person-a"));
        assert.deepStrictEqual(told, ["unknown"]);
        // The loader reads again and grants a lease for A; then A binds again and the write stalls.
        assert.isTrue(Option.isSome((yield* binding.snapshot).account));
        yield* TestClock.adjust("1 second");
        gate.stall = true;
        const rebinding = yield* bounded(binding.bind(idToken("person-a")));
        assert.isAtMost(Option.getOrThrow(rebinding).took, WRITE_WAIT_MILLIS);
        assert.deepStrictEqual(told, ["unknown", "unknown"], "the stalled write left the lease on");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          harness([], numbered(), boundByRelay, {
            secrets: (real) => {
              const memory = inMemory(real);
              return {
                ...memory,
                set: (name, value) =>
                  Effect.suspend(() => {
                    if (name !== BINDING_SECRET) return memory.set(name, value);
                    if (gate.stall) return Effect.never;
                    if (!gate.failSet) return memory.set(name, value);
                    gate.failSet = false;
                    return Effect.fail(
                      new ServerSecretStore.SecretStorePersistError({
                        resource: `secret ${name}`,
                        cause: new Error("the disk erred for a moment"),
                      }),
                    );
                  }),
              };
            },
          }),
        ),
      ),
    );
  }),
);

it.effect(
  "a relay bind sends nothing once superseded, and binds reach TruSphere one at a time",
  () =>
    Effect.gen(function* () {
      const sent: Array<Sent> = [];
      const relayPending = yield* Deferred.make<void>();
      const releaseRelay = yield* Deferred.make<void>();
      let holdRelay = false;
      yield* Effect.gen(function* () {
        const binding = yield* KevBinding.KevBinding;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
        // B signs in with Google while the relay attests for an automatic renewal judged before.
        const due = Option.getOrThrow(yield* binding.needsRelayBind);
        const outcome = yield* binding.bindRelay(
          () => binding.bind(idToken("person-b")).pipe(Effect.as(ATTESTATION)),
          due,
        );
        assert.strictEqual(outcome._tag, "superseded");
        assert.isFalse(
          sent.some((request) => request.url.endsWith("/api/v1/trucode/bind-relay")),
          "the superseded relay bind still asked TruSphere, which revokes B as it binds",
        );
        // A relay bind is with TruSphere; a Google bind waits for it rather than racing it.
        holdRelay = true;
        sent.length = 0;
        const relaying = yield* Effect.forkChild(
          binding.bindRelay(() => Effect.succeed(ATTESTATION)),
        );
        yield* Deferred.await(relayPending);
        const binding2 = yield* Effect.forkChild(binding.bind(idToken("person-c")), {
          startImmediately: true,
        });
        assert.deepStrictEqual(
          sent.map((request) => new URL(request.url).pathname),
          ["/api/v1/trucode/bind-relay"],
          "two binds were with TruSphere at once",
        );
        yield* Deferred.succeed(releaseRelay, undefined);
        assert.strictEqual((yield* Fiber.join(relaying))._tag, "bound");
        assert.strictEqual((yield* Fiber.join(binding2))._tag, "bound");
        assert.strictEqual((yield* binding.status).source, "google");
      }).pipe(
        Effect.provide(
          harness(sent, numbered(), boundByRelay, {
            secrets: inMemory,
            beforeBindReply: (request) =>
              holdRelay && request.url.endsWith("/api/v1/trucode/bind-relay")
                ? Deferred.succeed(relayPending, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseRelay)),
                  )
                : Effect.void,
          }),
        ),
      );
    }),
);

/** A binding token as TruSphere mints it: a JWT whose `jti` is the binding row. */
const rowToken = (row: string, serial: number) =>
  `h.${Buffer.from(JSON.stringify({ jti: row, n: serial })).toString("base64url")}.s${serial}`;

it.effect("a late revocation of an old token voids the renewed token for the same binding", () =>
  Effect.gen(function* () {
    let issued = 0;
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      yield* binding.bind(idToken("person-a"));
      const sign = binding.authorize({ endpoint: `${BASE}/x`, body: new Uint8Array(), bot: "b" });
      const old = Option.getOrThrow(yield* sign);
      // The binding renews: a new token for the same row.
      yield* TestClock.adjust("28 days");
      const renewed = Option.getOrThrow(yield* sign);
      assert.notStrictEqual(renewed["x-kev-binding"], old["x-kev-binding"]);
      // A refusal of the old token that isn't about the row leaves the renewed one.
      yield* binding.forget(old, "KEV_NOT_BOUND");
      assert.isTrue(Option.isSome(yield* binding.account));
      // TruSphere revoked the row: the old token's late refusal says so, and voids the renewal too.
      yield* binding.forget(old, "KEV_BINDING_REVOKED");
      assert.isTrue(Option.isNone(yield* binding.account), "the revoked binding's renewal served");
      assert.isTrue(Option.isNone(yield* sign));
    }).pipe(
      Effect.provide(
        harness(
          [],
          () =>
            Response.json({
              success: true,
              data: { bindingToken: rowToken("row-1", ++issued), expiresIn: 2_592_000 },
            }),
          boundByRelay,
          { secrets: inMemory },
        ),
      ),
    );
  }),
);

it.effect("a bind answered after the key rotated is not written over the new key's", () =>
  Effect.gen(function* () {
    const pending = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let hold = true;
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      // A's bind is with TruSphere when the key rotates.
      const binding1 = yield* Effect.forkChild(binding.bind(idToken("person-a")));
      yield* Deferred.await(pending);
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, sha256(RELAY_KEY));
      hold = false;
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual(
        (yield* Fiber.join(binding1))._tag,
        "failed",
        "the old key's answer was written",
      );
      assert.strictEqual((yield* binding.status).state, "not-bound");
      // The new key binds as usual.
      assert.strictEqual((yield* binding.bind(idToken("person-b")))._tag, "bound");
      assert.strictEqual((yield* binding.status).state, "bound");
    }).pipe(
      Effect.provide(
        harness([], numbered(), boundByRelay, {
          secrets: inMemory,
          beforeBindReply: () =>
            hold
              ? Deferred.succeed(pending, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
        }),
      ),
    );
  }),
);

it.effect("a bind whose answer's body never comes ends at its deadline", () =>
  Effect.gen(function* () {
    const asked = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const binding = yield* KevBinding.KevBinding;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* secrets.set(TEAM_RELAY_KEY_SECRET, RELAY_KEY);
      const binding1 = yield* Effect.forkChild(binding.bind(idToken("person-a")));
      yield* Deferred.await(asked);
      yield* TestClock.adjust("15 seconds");
      const outcome = yield* TestClock.withLive(
        Effect.timeoutOption(Fiber.join(binding1), "10 seconds"),
      );
      assert.isTrue(Option.isSome(outcome), "the bind waited on the body past its deadline");
      assert.deepStrictEqual(Option.getOrThrow(outcome), {
        _tag: "failed",
        failure: { reason: "unreachable" },
      });
    }).pipe(
      Effect.provide(
        harness(
          [],
          () =>
            new Response(new ReadableStream({ start: () => {} }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          boundByRelay,
          {
            secrets: inMemory,
            beforeBindReply: () => Deferred.succeed(asked, undefined).pipe(Effect.asVoid),
          },
        ),
      ),
    );
  }),
);
