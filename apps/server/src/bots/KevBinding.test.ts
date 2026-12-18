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
import {
  HttpClient,
  HttpClientError,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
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
