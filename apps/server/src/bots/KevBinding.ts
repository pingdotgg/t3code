import { schnorr } from "@noble/curves/secp256k1";
import { bytesToHex } from "@noble/hashes/utils";
import * as NodeOS from "node:os";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

import type { TruSphereBindingFailure, TruSphereBindingStatus } from "@t3tools/contracts";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import {
  nostrAuthorization,
  signHttpAuth,
  signHttpRequest,
  TEAM_RELAY_KEY_SECRET,
} from "../teamRelay/nip98.ts";

/**
 * This server's binding for Kev through TruSphere (trusphere `POST /api/v1/kev/bind`). TruSphere
 * keeps no record of a server's Nostr key, so the relay sign-in's Google ID token, signed by that
 * key, buys a binding token instead. Every Kev call then carries the token and a fresh NIP-98
 * signature by the same key. The token lives in the secret store only.
 */
export class KevBinding extends Context.Service<
  KevBinding,
  {
    /**
     * Binds this server's relay key with a relay sign-in's Google ID token. Never fails: a
     * failure is the outcome, kept for `status` until a bind works.
     */
    readonly bind: (idToken: string) => Effect.Effect<KevBindOutcome>;
    /** Whether this server holds a usable binding, and why the last bind failed. */
    readonly status: Effect.Effect<TruSphereBindingStatus>;
    /**
     * The headers for one POST of exactly `body` to `endpoint`, renewing the binding first when it
     * is close to expiry. None while this server holds no usable binding.
     */
    readonly authorize: (input: {
      readonly endpoint: string;
      readonly body: Uint8Array;
      readonly bot: string;
    }) => Effect.Effect<Option.Option<Readonly<Record<string, string>>>>;
    /** `authorize` for any method; `url` is the exact URL sent and `body` undefined for none. */
    readonly authorizeRequest: (input: {
      readonly url: string;
      readonly method: string;
      readonly body: Uint8Array | undefined;
      readonly bot: string;
    }) => Effect.Effect<Option.Option<Readonly<Record<string, string>>>>;
    /** Drops the binding TruSphere no longer accepts; the next sign-in binds again. */
    readonly forget: Effect.Effect<void>;
  }
>()("t3/bots/KevBinding") {}

export type KevBindOutcome =
  | { readonly _tag: "bound"; readonly expiresAt: number }
  | { readonly _tag: "failed"; readonly failure: TruSphereBindingFailure };

const BINDING_SECRET = "kev-trusphere-binding";
const BIND_PATH = "/api/v1/kev/bind";
const SYSTEM_ONE_PATH = "/api/v1/kev/systemone";
/** Tokens last 30 days; renewing in the last three leaves room for a laptop that sleeps. */
const RENEW_WITHIN_MILLIS = 3 * 24 * 60 * 60_000;

const StoredBinding = Schema.Struct({
  token: Schema.String,
  expiresAt: Schema.Finite,
  /** The relay key and TruSphere it was bound for; a new key or host needs a new sign-in. */
  pubkey: Schema.String,
  base: Schema.String,
});
const decodeStored = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredBinding));
const encodeStored = Schema.encodeEffect(Schema.fromJsonString(StoredBinding));

const BindReply = Schema.Struct({
  success: Schema.Literal(true),
  data: Schema.Struct({
    bindingToken: Schema.String.check(Schema.isNonEmpty()),
    expiresIn: Schema.Finite.check(Schema.isGreaterThan(0)),
  }),
});
const decodeBindReply = Schema.decodeUnknownEffect(BindReply);

const BindBody = Schema.Struct({
  idToken: Schema.String,
  /** Which machine the binding is for, so TruSphere can list and revoke it on its own. */
  deviceLabel: Schema.optionalKey(Schema.String),
});
const encodeBindBody = Schema.encodeEffect(Schema.fromJsonString(BindBody));

/** The hostname as a device label: at most 64 characters, never a username or email. */
const deviceLabel = (hostname: string) => hostname.trim().slice(0, 64) || undefined;

/** Codes after which this binding is dead until the next sign-in binds again. */
export const DEAD_BINDING_CODES: ReadonlySet<string> = new Set([
  "KEV_NOT_BOUND",
  "KEV_BINDING_REVOKED",
]);

/** TruSphere's error envelope; `code` and `reason` are fixed tokens, safe to log and audit. */
const ErrorEnvelope = Schema.Struct({
  success: Schema.Literal(false),
  code: Schema.String.check(Schema.isPattern(/^KEV_[A-Z_]{1,40}$/u)),
  reason: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-z_]{1,32}$/u))),
});
const decodeErrorEnvelope = Schema.decodeUnknownOption(ErrorEnvelope);

/** TruSphere's base URL: https, or http on this machine for development. */
export const truSphereBase = (setting: string) => {
  if (!URL.canParse(setting.trim())) return null;
  const url = new URL(setting.trim());
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return url.toString().replace(/\/+$/u, "");
};

/** Kev's System One route on the TruSphere at `setting`, or null when it isn't a usable URL. */
export const truSphereKevEndpoint = (setting: string) => {
  const base = truSphereBase(setting);
  return base === null ? null : `${base}${SYSTEM_ONE_PATH}`;
};

/** A bot's `X-Kev-Bot` label: TruSphere's own rate bucket per bot, `[A-Za-z0-9._:-]{1,64}`. */
const kevBotLabel = (botId: string) =>
  botId.replaceAll(/[^A-Za-z0-9._:-]/gu, "-").slice(0, 64) || "default";

const encoder = new TextEncoder();

type PostBindResult =
  | { readonly _tag: "bound"; readonly binding: typeof StoredBinding.Type }
  | Extract<KevBindOutcome, { readonly _tag: "failed" }>;

const failed = (reason: TruSphereBindingFailure["reason"]): KevBindOutcome => ({
  _tag: "failed",
  failure: { reason },
});

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  const http = yield* HttpClient.HttpClient;
  const device = deviceLabel(NodeOS.hostname());

  const currentBase = settings.getSettings.pipe(
    Effect.map((current) => truSphereBase(current.teamRelayTruSphereUrl)),
  );
  const relayKey = secrets.get(TEAM_RELAY_KEY_SECRET);

  const store = (binding: typeof StoredBinding.Type) =>
    encodeStored(binding).pipe(
      Effect.flatMap((json) => secrets.set(BINDING_SECRET, encoder.encode(json))),
    );

  /** POSTs `body` to TruSphere's bind route. Logs statuses and codes only. */
  const postBind = Effect.fnUntraced(function* (input: {
    readonly base: string;
    readonly key: Uint8Array;
    readonly body: Uint8Array;
    readonly renewing?: string;
  }) {
    const endpoint = `${input.base}${BIND_PATH}`;
    const now = yield* Clock.currentTimeMillis;
    const event = signHttpAuth(input.key, endpoint, input.body, Math.floor(now / 1000));
    const request = HttpClientRequest.post(endpoint).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.setHeader("authorization", nostrAuthorization(event)),
      input.renewing === undefined
        ? (request) => request
        : HttpClientRequest.setHeader("x-kev-binding", input.renewing),
      HttpClientRequest.bodyUint8Array(input.body, "application/json"),
    );
    const response = yield* http
      .execute(request)
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout("15 seconds"),
        Effect.option,
      );
    if (Option.isNone(response)) {
      yield* Effect.logWarning("binding this server for Kev through TruSphere failed", {
        renewing: input.renewing !== undefined,
        reason: "unreachable",
      });
      return failed("unreachable") as PostBindResult;
    }
    return yield* answer(response.value, now, input);
  });

  const answer = Effect.fnUntraced(function* (
    response: HttpClientResponse.HttpClientResponse,
    now: number,
    input: { readonly base: string; readonly key: Uint8Array; readonly renewing?: string },
  ) {
    const json = yield* response.json.pipe(Effect.orElseSucceed(() => null));
    const reply = yield* decodeBindReply(json).pipe(Effect.option);
    if (response.status !== 200 || Option.isNone(reply)) {
      const envelope = decodeErrorEnvelope(json);
      yield* Effect.logWarning("binding this server for Kev through TruSphere failed", {
        renewing: input.renewing !== undefined,
        status: response.status,
        ...(Option.isSome(envelope)
          ? { code: envelope.value.code, reason: envelope.value.reason }
          : {}),
      });
      if (
        input.renewing !== undefined &&
        Option.isSome(envelope) &&
        DEAD_BINDING_CODES.has(envelope.value.code)
      ) {
        yield* secrets.remove(BINDING_SECRET);
      }
      return {
        _tag: "failed",
        failure: {
          reason: "refused",
          status: response.status,
          ...(Option.isSome(envelope) ? { code: envelope.value.code } : {}),
        },
      } as PostBindResult;
    }
    const bound: PostBindResult = {
      _tag: "bound",
      binding: {
        token: reply.value.data.bindingToken,
        expiresAt: now + reply.value.data.expiresIn * 1000,
        pubkey: bytesToHex(schnorr.getPublicKey(input.key)),
        base: input.base,
      },
    };
    return bound;
  });

  const lastFailure = yield* Ref.make<TruSphereBindingFailure | null>(null);

  const bind: KevBinding["Service"]["bind"] = Effect.fn("KevBinding.bind")(
    function* (idToken) {
      const base = yield* currentBase;
      if (base === null) return failed("no-trusphere-url");
      const key = yield* relayKey;
      if (Option.isNone(key)) return failed("no-relay-key");
      const attempt = (labelled: boolean) =>
        encodeBindBody({
          idToken,
          ...(labelled && device !== undefined ? { deviceLabel: device } : {}),
        }).pipe(
          Effect.flatMap((body) => postBind({ base, key: key.value, body: encoder.encode(body) })),
        );
      let result = yield* attempt(true);
      // A TruSphere that predates device labels refuses the unknown key; bind without it.
      if (
        result._tag === "failed" &&
        result.failure.code === "KEV_INVALID_REQUEST" &&
        device !== undefined
      ) {
        result = yield* attempt(false);
      }
      if (result._tag === "failed") return result;
      yield* store(result.binding);
      return { _tag: "bound", expiresAt: result.binding.expiresAt } as const;
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause(() => Effect.succeed(failed("failed"))),
        Effect.tap((outcome) =>
          outcome._tag === "bound"
            ? Ref.set(lastFailure, null)
            : Ref.set(lastFailure, outcome.failure).pipe(
                Effect.andThen(
                  Effect.logWarning("binding this server for TruSphere failed", outcome.failure),
                ),
              ),
        ),
      ),
  );

  const status: KevBinding["Service"]["status"] = Effect.gen(function* () {
    const failure = yield* Ref.get(lastFailure);
    const none = { state: "not-bound", expiresAt: null, lastFailure: failure } as const;
    const base = yield* currentBase;
    const key = yield* relayKey;
    const saved = yield* secrets.get(BINDING_SECRET);
    if (Option.isNone(saved)) return none;
    const binding = yield* decodeStored(new TextDecoder().decode(saved.value));
    const now = yield* Clock.currentTimeMillis;
    const state =
      binding.base !== base
        ? "trusphere-changed"
        : Option.isNone(key) || binding.pubkey !== bytesToHex(schnorr.getPublicKey(key.value))
          ? "key-changed"
          : binding.expiresAt <= now
            ? "expired"
            : "bound";
    return { state, expiresAt: binding.expiresAt, lastFailure: failure } as const;
  }).pipe(
    Effect.catchCause(() =>
      Ref.get(lastFailure).pipe(
        Effect.map((failure): TruSphereBindingStatus => ({
          state: "not-bound",
          expiresAt: null,
          lastFailure: failure,
        })),
      ),
    ),
    Effect.withSpan("KevBinding.status"),
  );

  const authorizeRequest: KevBinding["Service"]["authorizeRequest"] = Effect.fn(
    "KevBinding.authorizeRequest",
  )(
    function* (input) {
      const base = yield* currentBase;
      const key = yield* relayKey;
      const saved = yield* secrets.get(BINDING_SECRET);
      if (base === null || Option.isNone(key) || Option.isNone(saved)) return Option.none();
      let binding = yield* decodeStored(new TextDecoder().decode(saved.value));
      const pubkey = bytesToHex(schnorr.getPublicKey(key.value));
      const now = yield* Clock.currentTimeMillis;
      if (binding.base !== base || binding.pubkey !== pubkey || binding.expiresAt <= now) {
        return Option.none();
      }
      if (binding.expiresAt - now < RENEW_WITHIN_MILLIS) {
        const renewed = yield* postBind({
          base,
          key: key.value,
          body: encoder.encode("{}"),
          renewing: binding.token,
        }).pipe(
          Effect.map((result) =>
            result._tag === "bound" ? Option.some(result.binding) : Option.none(),
          ),
          Effect.catchCause(() => Effect.succeedNone),
        );
        if (Option.isSome(renewed)) {
          binding = renewed.value;
          yield* store(binding);
        }
      }
      const event = signHttpRequest(
        key.value,
        { u: input.url, method: input.method, body: input.body },
        Math.floor(now / 1000),
      );
      return Option.some({
        authorization: nostrAuthorization(event),
        "x-kev-binding": binding.token,
        "x-kev-bot": kevBotLabel(input.bot),
      });
    },
    Effect.catchCause(() =>
      Effect.logWarning("reading this server's Kev binding failed").pipe(Effect.as(Option.none())),
    ),
  );

  const authorize: KevBinding["Service"]["authorize"] = (input) =>
    authorizeRequest({ url: input.endpoint, method: "POST", body: input.body, bot: input.bot });

  const forget: KevBinding["Service"]["forget"] = secrets.remove(BINDING_SECRET).pipe(
    Effect.catchCause(() => Effect.logWarning("forgetting this server's Kev binding failed")),
    Effect.withSpan("KevBinding.forget"),
  );

  return KevBinding.of({ bind, status, authorize, authorizeRequest, forget });
});

export const layer = Layer.effect(KevBinding, make);

/** The binding over fetch. */
export const layerLive = layer.pipe(Layer.provide(FetchHttpClient.layer));

/** The binding as the generic signed HTTP client's credential, for the extension slot. */
export const layerSignedHttpCredential = Layer.effect(
  SignedHttpClient.SignedHttpCredential,
  Effect.gen(function* () {
    const binding = yield* KevBinding;
    const settings = yield* ServerSettings.ServerSettingsService;
    return SignedHttpClient.SignedHttpCredential.of({
      baseUrl: settings.getSettings.pipe(
        Effect.map((current) => Option.fromNullishOr(truSphereBase(current.teamRelayTruSphereUrl))),
        Effect.orElseSucceed(() => Option.none()),
      ),
      authorize: Effect.fn("KevBinding.authorizeSignedHttp")(function* (input) {
        return yield* binding.authorizeRequest({
          url: input.url,
          method: input.method,
          body: input.body,
          bot: input.label ?? "extension",
        });
      }),
      isDeadCredentialCode: (code) => DEAD_BINDING_CODES.has(code),
      missingCredentialMessage:
        "TruCode isn't connected to TruSphere. Connect it in Settings → Messaging.",
      forget: binding.forget,
    });
  }),
);
