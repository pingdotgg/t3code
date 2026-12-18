import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import * as NodeOS from "node:os";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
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
    /**
     * Binds with the relay vouching for this server's key (trusphere `POST
     * /api/v1/trucode/bind-relay`). `attest` gets TruSphere's origin and returns the relay's
     * signed attestation, or why the relay wouldn't give one. Never fails, like `bind`.
     */
    readonly bindRelay: (
      attest: (audience: string) => Effect.Effect<unknown, TruSphereBindingFailure>,
      onlyIf?: number,
    ) => Effect.Effect<KevBindOutcome>;
    /**
     * Some(generation) when relay trust should bind now: no usable binding for this key and
     * TruSphere, or a relay binding in its last 2 days. None while no TruSphere URL is set. Pass
     * the generation to `bindRelay` so a binding written meanwhile is never overwritten.
     */
    readonly needsRelayBind: Effect.Effect<Option.Option<number>>;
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
    /**
     * `authorize` for any method; `url` is the exact URL sent and `body` undefined for none. With
     * `account`, None unless the binding it signs with is that account (its `account` fingerprint),
     * judged from the same read that signs.
     */
    readonly authorizeRequest: (input: {
      readonly url: string;
      readonly method: string;
      readonly body: Uint8Array | undefined;
      readonly bot: string;
      readonly account?: string | undefined;
    }) => Effect.Effect<Option.Option<Readonly<Record<string, string>>>>;
    /**
     * Drops the binding TruSphere no longer accepts; the next sign-in binds again. With the headers
     * a refused request was signed with, only while the binding is still the one they came from.
     */
    readonly forget: (signedWith?: Readonly<Record<string, string>>) => Effect.Effect<void>;
    /**
     * A fingerprint of the account this server is bound as, while the binding is usable (not
     * expired): SHA-256 of the TruSphere, the relay key, and the Google account or relay-attested
     * email that was bound. Changes when another person binds. None without a usable binding.
     */
    readonly account: Effect.Effect<Option.Option<string>>;
    /**
     * `account` with the binding's generation, read together: the generation moves on with every
     * write or removal of the binding and every change of TruSphere's URL, so an answer asked for
     * at one generation is known to be stale at another, even if the account is the same again.
     * Fails, rather than answering, while a write runs across the read.
     */
    readonly snapshot: Effect.Effect<
      {
        readonly account: Option.Option<string>;
        readonly generation: number;
        /** When the binding runs out (epoch millis), null without an account. */
        readonly expiresAt: number | null;
      },
      BindingInFlux
    >;
    /**
     * Calls `listener` at every write or removal of the binding, and every change of TruSphere's
     * URL, while the scope is open: "unknown" as a write that may change the account begins, then
     * the account it left (from its own result, never read again) with when its binding runs out,
     * or "unknown" (and null) when it failed or the URL changed.
     */
    readonly onAccountChange: (
      listener: (change: AccountChange, expiresAt: number | null) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/bots/KevBinding") {}

/** What `onAccountChange` listeners are told: the account bound now, or that it is not known. */
export type AccountChange = Option.Option<string> | "unknown";

/** A read of the binding that a write ran across, three times running. */
export class BindingInFlux extends Schema.TaggedError<BindingInFlux>()(
  "KevBinding/BindingInFlux",
  {},
) {}

export type KevBindOutcome =
  | { readonly _tag: "bound"; readonly expiresAt: number }
  /** A conditional bind dropped because the binding was written since it was asked for. */
  | { readonly _tag: "superseded" }
  | { readonly _tag: "failed"; readonly failure: TruSphereBindingFailure };

const BINDING_SECRET = "kev-trusphere-binding";
const BIND_PATH = "/api/v1/kev/bind";
const RELAY_BIND_PATH = "/api/v1/trucode/bind-relay";
const SYSTEM_ONE_PATH = "/api/v1/kev/systemone";
/** Tokens last 30 days; renewing in the last three leaves room for a laptop that sleeps. */
const RENEW_WITHIN_MILLIS = 3 * 24 * 60 * 60_000;
/** How long a read of the binding waits for a write under way; within the add-on's 10 s. */
const WRITE_WAIT = "5 seconds";
/** Relay bindings last 7 days and renew with a fresh attestation in the last two. */
const RELAY_RENEW_WITHIN_MILLIS = 2 * 24 * 60 * 60_000;

const StoredBinding = Schema.Struct({
  token: Schema.String,
  expiresAt: Schema.Finite,
  /** The relay key and TruSphere it was bound for; a new key or host needs a new sign-in. */
  pubkey: Schema.String,
  base: Schema.String,
  /** Absent on bindings stored before relay trust: those came from a Google sign-in. */
  source: Schema.optionalKey(Schema.Literals(["google", "relay"])),
  /**
   * Who was bound: the Google account (`sub`) of a Google sign-in, or `email:<address>` the relay
   * attested. Absent on older bindings, whose account is then known by the bound key alone.
   */
  subject: Schema.optionalKey(Schema.String),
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

const RelayBindBody = Schema.Struct({
  attestation: Schema.Unknown,
  deviceLabel: Schema.optionalKey(Schema.String),
});
const encodeRelayBindBody = Schema.encodeEffect(Schema.fromJsonString(RelayBindBody));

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
  code: Schema.String.check(Schema.isPattern(/^(?:KEV|RELAY_TRUST)_[A-Z_]{1,40}$/u)),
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

/** The `sub` claim of a Google ID token TruSphere accepted; undefined when it has none. */
const googleSubject = (idToken: string): string | undefined => {
  const payload = idToken.split(".")[1];
  if (payload === undefined) return undefined;
  try {
    const claims: unknown = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(payload.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
          c.charCodeAt(0),
        ),
      ),
    );
    const sub = (claims as { readonly sub?: unknown } | null)?.sub;
    return typeof sub === "string" && sub !== "" ? sub : undefined;
  } catch {
    return undefined;
  }
};

/** The verified email a relay attestation names (its `email` tag); undefined without one. */
const attestedSubject = (attestation: unknown): string | undefined => {
  const tags = (attestation as { readonly tags?: unknown } | null)?.tags;
  if (!Array.isArray(tags)) return undefined;
  const email = tags.find(
    (tag): tag is [string, string] =>
      Array.isArray(tag) && tag[0] === "email" && typeof tag[1] === "string" && tag[1] !== "",
  );
  return email === undefined ? undefined : `email:${email[1].toLowerCase()}`;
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

  /** The `account` fingerprint of `binding`. */
  const fingerprint = (binding: {
    readonly base: string;
    readonly pubkey: string;
    readonly source?: string | undefined;
    readonly subject?: string | undefined;
  }) =>
    bytesToHex(
      sha256(
        encoder.encode(
          [binding.base, binding.pubkey, binding.source ?? "google", binding.subject ?? ""].join(
            "\n",
          ),
        ),
      ),
    );

  // ── Writes ──────────────────────────────────────────────────────────────────────────────────
  // Every write of the binding runs under `writeLock`, one at a time, and moves `generation` on
  // twice: as it begins (odd while it runs) and as its store calls settle. A read is consistent when
  // it saw the same even generation before and after it (`consistent`).
  const writeLock = yield* Semaphore.make(1);
  let generation = 0;
  // The account a consistent read or a write saw at `generation`; a write to the same one is no
  // change of account.
  let known: { readonly generation: number; readonly account: Option.Option<string> } | null = null;
  const sameAccount = (left: Option.Option<string>, right: Option.Option<string>) =>
    Option.getOrNull(left) === Option.getOrNull(right);
  const listeners = new Set<
    (change: AccountChange, expiresAt: number | null) => Effect.Effect<void>
  >();
  // Each listener is told what the write left, from the write's own result: nothing is read again,
  // so a store that hangs never holds the write, nor an interrupt of it.
  const tell = (change: AccountChange, expiresAt: number | null = null) =>
    Effect.suspend(() =>
      Effect.forEach([...listeners], (listener) => Effect.exit(listener(change, expiresAt)), {
        discard: true,
      }),
    );
  const atGeneration = (expected: number) => Effect.sync(() => expected === generation);

  /**
   * Runs `write`, leaving `after` bound; listeners hear "unknown" first unless the account is known
   * to stay. Its own fiber holds the lock until the store's calls settle, even if the caller is cut
   * short (Node cannot abort them). With `onlyIf`, judged under the lock, dropped (false) unless it
   * holds.
   */
  const mutate = <E>(
    write: Effect.Effect<void, E>,
    after: Option.Option<string>,
    expiresAt: number | null,
    onlyIf?: Effect.Effect<boolean>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* restore(writeLock.take(1));
        const proceed = onlyIf === undefined ? undefined : yield* Effect.exit(restore(onlyIf));
        if (proceed !== undefined && !(Exit.isSuccess(proceed) && proceed.value)) {
          yield* writeLock.release(1);
          return false;
        }
        const unchanged =
          known !== null && known.generation === generation && sameAccount(known.account, after);
        known = null;
        const began = ++generation;
        if (!unchanged) yield* tell("unknown");
        const settled = yield* Effect.forkDetach(
          Effect.exit(write).pipe(
            Effect.tap((exit) =>
              Effect.suspend(() => {
                const settledClean = generation === began;
                generation += 1;
                if (settledClean && Exit.isSuccess(exit)) known = { generation, account: after };
                return Exit.isSuccess(exit) ? tell(after, expiresAt) : tell("unknown");
              }),
            ),
            Effect.ensuring(writeLock.release(1)),
          ),
          { startImmediately: true },
        );
        const exit = yield* restore(Fiber.join(settled));
        if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
        return true;
      }),
    );
  const noteKnown = (at: number, account: Option.Option<string>) =>
    Effect.sync(() => {
      if (at === generation) known = { generation: at, account };
    });

  /**
   * `read` with the generation it saw; tried again while a write ran across it, three times. A
   * write under way is waited for first, up to `WRITE_WAIT`, so a read during one is not lost.
   */
  const consistent = Effect.fn("KevBinding.consistent")(function* <A, E>(
    read: Effect.Effect<A, E>,
  ) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (generation % 2 === 1) {
        yield* writeLock.withPermit(Effect.void).pipe(Effect.timeoutOption(WRITE_WAIT));
      }
      const before = generation;
      const value = yield* read;
      if (before % 2 === 0 && before === generation) return { value, generation: before };
      yield* Effect.yieldNow;
    }
    return yield* new BindingInFlux();
  });

  const store = (binding: typeof StoredBinding.Type, onlyIf?: number) =>
    encodeStored(binding).pipe(
      Effect.flatMap((json) =>
        mutate(
          secrets.set(BINDING_SECRET, encoder.encode(json)),
          Option.some(fingerprint(binding)),
          binding.expiresAt,
          onlyIf === undefined ? undefined : atGeneration(onlyIf),
        ),
      ),
    );

  /** POSTs `body` to TruSphere's bind route. Logs statuses and codes only. */
  const postBind = Effect.fnUntraced(function* (input: {
    readonly base: string;
    readonly key: Uint8Array;
    readonly body: Uint8Array;
    readonly renewing?: string;
    readonly source?: "relay";
    readonly subject?: string | undefined;
  }) {
    const endpoint = `${input.base}${input.source === "relay" ? RELAY_BIND_PATH : BIND_PATH}`;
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
    input: {
      readonly base: string;
      readonly key: Uint8Array;
      readonly renewing?: string;
      readonly source?: "relay";
      readonly subject?: string | undefined;
    },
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
      // A renewal TruSphere calls dead is acted on by its caller (`sign`), under the write lock.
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
        source: input.source ?? "google",
        ...(input.subject === undefined ? {} : { subject: input.subject }),
      },
    };
    return bound;
  });

  const lastFailure = yield* Ref.make<TruSphereBindingFailure | null>(null);

  const recordOutcome = <E>(effect: Effect.Effect<KevBindOutcome, E>) =>
    effect.pipe(
      Effect.catchCause(() => Effect.succeed(failed("failed"))),
      Effect.tap((outcome) =>
        outcome._tag === "superseded"
          ? Effect.void
          : outcome._tag === "bound"
            ? Ref.set(lastFailure, null)
            : Ref.set(lastFailure, outcome.failure).pipe(
                Effect.andThen(
                  Effect.logWarning("binding this server for TruSphere failed", outcome.failure),
                ),
              ),
      ),
    );

  const bind: KevBinding["Service"]["bind"] = Effect.fn("KevBinding.bind")(function* (idToken) {
    const base = yield* currentBase;
    if (base === null) return failed("no-trusphere-url");
    const key = yield* relayKey;
    if (Option.isNone(key)) return failed("no-relay-key");
    const attempt = (labelled: boolean) =>
      encodeBindBody({
        idToken,
        ...(labelled && device !== undefined ? { deviceLabel: device } : {}),
      }).pipe(
        Effect.flatMap((body) =>
          postBind({
            base,
            key: key.value,
            body: encoder.encode(body),
            subject: googleSubject(idToken),
          }),
        ),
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
  }, recordOutcome);

  const bindRelay: KevBinding["Service"]["bindRelay"] = Effect.fn("KevBinding.bindRelay")(
    function* (attest, onlyIf) {
      const base = yield* currentBase;
      if (base === null) return failed("no-trusphere-url");
      const key = yield* relayKey;
      if (Option.isNone(key)) return failed("no-relay-key");
      const attestation = yield* attest(new URL(base).origin).pipe(Effect.result);
      if (attestation._tag === "Failure")
        return { _tag: "failed", failure: attestation.failure } as KevBindOutcome;
      const body = yield* encodeRelayBindBody({
        attestation: attestation.success,
        ...(device === undefined ? {} : { deviceLabel: device }),
      });
      const result = yield* postBind({
        base,
        key: key.value,
        body: encoder.encode(body),
        source: "relay",
        subject: attestedSubject(attestation.success),
      });
      if (result._tag === "failed") return result;
      if (!(yield* store(result.binding, onlyIf))) return { _tag: "superseded" } as const;
      return { _tag: "bound", expiresAt: result.binding.expiresAt } as const;
    },
    recordOutcome,
  );

  /** The stored binding with whether it's usable for this key and TruSphere now. */
  const current = Effect.gen(function* () {
    const base = yield* currentBase;
    const key = yield* relayKey;
    const saved = yield* secrets.get(BINDING_SECRET);
    const now = yield* Clock.currentTimeMillis;
    if (Option.isNone(saved)) return { base, binding: null, now } as const;
    const binding = yield* decodeStored(new TextDecoder().decode(saved.value));
    const state =
      binding.base !== base
        ? "trusphere-changed"
        : Option.isNone(key) || binding.pubkey !== bytesToHex(schnorr.getPublicKey(key.value))
          ? "key-changed"
          : binding.expiresAt <= now
            ? "expired"
            : "bound";
    return { base, binding: { ...binding, state }, now } as const;
  });

  const needsRelayBind: KevBinding["Service"]["needsRelayBind"] = consistent(current).pipe(
    Effect.flatMap(({ value, generation: at }) => {
      const { base, binding, now } = value;
      if (base === null) return Effect.succeedNone;
      const usable = binding !== null && binding.state === "bound";
      return noteKnown(at, usable ? Option.some(fingerprint(binding)) : Option.none()).pipe(
        Effect.as(
          !usable ||
            (binding.source === "relay" && binding.expiresAt - now < RELAY_RENEW_WITHIN_MILLIS)
            ? Option.some(at)
            : Option.none<number>(),
        ),
      );
    }),
    // A write under way, or a binding that can't be read: asked again later.
    Effect.orElseSucceed(() => Option.none<number>()),
    Effect.withSpan("KevBinding.needsRelayBind"),
  );

  const status: KevBinding["Service"]["status"] = Effect.gen(function* () {
    const failure = yield* Ref.get(lastFailure);
    const { binding } = yield* current;
    if (binding === null)
      return { state: "not-bound", expiresAt: null, lastFailure: failure } as const;
    return {
      state: binding.state,
      expiresAt: binding.expiresAt,
      lastFailure: failure,
      source: binding.source ?? "google",
    } as const;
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

  /**
   * Headers from one consistent read of the binding. A Google binding close to expiry is renewed
   * first, once: stored, or removed when dead, only if nothing was written since that read; then
   * the binding is read again and judged afresh before anything is signed.
   */
  // The generation each set of headers was signed at, for `forget`.
  const signedAt = new WeakMap<object, number>();
  const sign = Effect.fn("KevBinding.sign")(function* (
    input: Parameters<KevBinding["Service"]["authorizeRequest"]>[0],
  ) {
    for (let mayRenew = true; ; mayRenew = false) {
      const read = yield* consistent(
        Effect.all({ base: currentBase, key: relayKey, saved: secrets.get(BINDING_SECRET) }),
      );
      const { base, key, saved } = read.value;
      if (base === null || Option.isNone(key) || Option.isNone(saved)) {
        return Option.none<Readonly<Record<string, string>>>();
      }
      const binding = yield* decodeStored(new TextDecoder().decode(saved.value));
      const pubkey = bytesToHex(schnorr.getPublicKey(key.value));
      const now = yield* Clock.currentTimeMillis;
      if (binding.base !== base || binding.pubkey !== pubkey || binding.expiresAt <= now) {
        return Option.none<Readonly<Record<string, string>>>();
      }
      yield* noteKnown(read.generation, Option.some(fingerprint(binding)));
      // A relay binding renews with a fresh attestation instead (TeamRelay's renewal).
      if (mayRenew && binding.source !== "relay" && binding.expiresAt - now < RENEW_WITHIN_MILLIS) {
        const result = yield* postBind({
          base,
          key: key.value,
          body: encoder.encode("{}"),
          renewing: binding.token,
          subject: binding.subject,
        }).pipe(Effect.catchCause(() => Effect.succeed(failed("unreachable") as PostBindResult)));
        if (result._tag === "bound") {
          yield* store(result.binding, read.generation);
        } else if (
          result.failure.code !== undefined &&
          DEAD_BINDING_CODES.has(result.failure.code)
        ) {
          // TruSphere no longer accepts it: no binding, told to listeners, nothing signed with it.
          yield* mutate(
            secrets.remove(BINDING_SECRET),
            Option.none(),
            null,
            atGeneration(read.generation),
          );
        }
        continue;
      }
      // Only as the account asked for: a binding that changed since is never signed with.
      if (input.account !== undefined && fingerprint(binding) !== input.account) {
        yield* Effect.logWarning("a signed request asked for another account than the bound one");
        return Option.none<Readonly<Record<string, string>>>();
      }
      const event = signHttpRequest(
        key.value,
        { u: input.url, method: input.method, body: input.body },
        Math.floor(now / 1000),
      );
      const headers = {
        authorization: nostrAuthorization(event),
        "x-kev-binding": binding.token,
        "x-kev-bot": kevBotLabel(input.bot),
      };
      signedAt.set(headers, read.generation);
      return Option.some<Readonly<Record<string, string>>>(headers);
    }
  });

  const authorizeRequest: KevBinding["Service"]["authorizeRequest"] = Effect.fn(
    "KevBinding.authorizeRequest",
  )(
    function* (input) {
      return yield* sign(input);
    },
    Effect.catchCause(() =>
      Effect.logWarning("reading this server's Kev binding failed").pipe(Effect.as(Option.none())),
    ),
  );

  const authorize: KevBinding["Service"]["authorize"] = (input) =>
    authorizeRequest({ url: input.endpoint, method: "POST", body: input.body, bot: input.bot });

  /** The token stored now, null without one. */
  const storedToken = secrets
    .get(BINDING_SECRET)
    .pipe(
      Effect.flatMap((saved) =>
        Option.isNone(saved)
          ? Effect.succeed(null)
          : decodeStored(new TextDecoder().decode(saved.value)).pipe(
              Effect.map((binding) => binding.token),
            ),
      ),
    );

  const forget: KevBinding["Service"]["forget"] = (signedWith) =>
    Effect.suspend(() => {
      if (signedWith === undefined)
        return mutate(secrets.remove(BINDING_SECRET), Option.none(), null);
      const at = signedAt.get(signedWith);
      if (at === undefined) return Effect.void;
      // A write begun from the binding these headers came from has not settled: its outcome may
      // still be the dead token's account, so the lease ends now, not once the lock is free.
      const early = generation === at + 1 ? tell("unknown") : Effect.void;
      // Written since: removed only if the refused token is still the one stored.
      const stillRefused = Effect.suspend(() =>
        at === generation
          ? Effect.succeed(true)
          : storedToken.pipe(
              Effect.timeoutOption(WRITE_WAIT),
              Effect.map(
                (token) => Option.isSome(token) && token.value === signedWith["x-kev-binding"],
              ),
              Effect.orElseSucceed(() => false),
            ),
      );
      return early.pipe(
        Effect.andThen(mutate(secrets.remove(BINDING_SECRET), Option.none(), null, stillRefused)),
      );
    }).pipe(
      Effect.catchCause(() => Effect.logWarning("forgetting this server's Kev binding failed")),
      Effect.withSpan("KevBinding.forget"),
    );

  const snapshot: KevBinding["Service"]["snapshot"] = consistent(
    current.pipe(
      Effect.map(({ binding }) =>
        // An expired binding authorizes nothing, so it names no one until it is bound again.
        binding === null || binding.state !== "bound"
          ? { account: Option.none<string>(), expiresAt: null }
          : { account: Option.some(fingerprint(binding)), expiresAt: binding.expiresAt },
      ),
      Effect.orElseSucceed(() => ({ account: Option.none<string>(), expiresAt: null })),
    ),
  ).pipe(
    Effect.tap(({ value, generation }) => noteKnown(generation, value.account)),
    Effect.map(({ value, generation }) => ({ ...value, generation })),
    Effect.withSpan("KevBinding.snapshot"),
  );

  const account: KevBinding["Service"]["account"] = snapshot.pipe(
    Effect.map(({ account }) => account),
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.withSpan("KevBinding.account"),
  );

  // Another TruSphere URL names another account (or none): a new generation, told as unknown, so
  // whatever was authorized for the binding as it was ends at once instead of at the next poll.
  // Not under the lock, which a write stalled on disk can hold; it stays odd while one runs.
  let lastBase = yield* currentBase.pipe(Effect.orElseSucceed(() => null));
  const settingsChanges = yield* settings.subscribeChanges;
  yield* settingsChanges.pipe(
    Stream.runForEach((next) =>
      Effect.suspend(() => {
        const base = truSphereBase(next.teamRelayTruSphereUrl);
        if (base === lastBase) return Effect.void;
        lastBase = base;
        generation += 2;
        known = null;
        return Effect.uninterruptible(tell("unknown"));
      }),
    ),
    Effect.forkScoped,
  );

  return KevBinding.of({
    bind,
    bindRelay,
    needsRelayBind,
    status,
    authorize,
    authorizeRequest,
    forget,
    account,
    snapshot,
    onAccountChange: Effect.fn("KevBinding.onAccountChange")(function* (listener) {
      yield* Effect.acquireRelease(
        Effect.sync(() => void listeners.add(listener)),
        () => Effect.sync(() => void listeners.delete(listener)),
      );
    }),
  });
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
          account: input.account,
        });
      }),
      isDeadCredentialCode: (code) => DEAD_BINDING_CODES.has(code),
      missingCredentialMessage:
        "TruHub isn't connected to TruSphere. Connect it in Settings → Messaging.",
      forget: binding.forget,
    });
  }),
);
