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
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type { TruSphereBindingFailure, TruSphereBindingStatus } from "@t3tools/contracts/teamRelay";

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
     * a refused request was signed with, only while their token is still the one stored, or with
     * `code` KEV_BINDING_REVOKED, a token for the same binding row.
     */
    readonly forget: (
      signedWith?: Readonly<Record<string, string>>,
      code?: string,
    ) => Effect.Effect<void>;
    /**
     * Runs `remove`, the relay key's removal, as one more write of the binding: listeners hear
     * "unknown" before it, the binding stays unreadable until the store's call settles, and they hear
     * "unknown" again then. False when it did not settle within its bound; it may still land.
     */
    readonly replaceKey: <E>(remove: Effect.Effect<void, E>) => Effect.Effect<boolean, E>;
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
/** TruSphere's decision engine (TSP-434). TruSphere also still serves /api/v1/kev/systemone. */
const SYSTEM_ONE_PATH = "/api/v1/decision-engine/decide";
/** Tokens last 30 days; renewing in the last three leaves room for a laptop that sleeps. */
const RENEW_WITHIN_MILLIS = 3 * 24 * 60 * 60_000;
/** How long a read of the binding waits for a write under way; within the add-on's 10 s. */
const WRITE_WAIT = "5 seconds";
/** How long a bind waits for the one before it: two 15 s requests and a store. */
const BIND_LOCK_WAIT = "40 seconds";
/** How many tokens TruSphere refused are remembered, so none is signed with again. */
const REFUSED_KEPT = 64;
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

/** The decision engine route on the TruSphere at `setting`, or null when it isn't a usable URL. */
export const truSphereKevEndpoint = (setting: string) => {
  const base = truSphereBase(setting);
  return base === null ? null : `${base}${SYSTEM_ONE_PATH}`;
};

/** A string claim of a JWT, read without verifying it; undefined when it has none. */
const jwtClaim = (jwt: string, name: "sub" | "jti"): string | undefined => {
  const payload = jwt.split(".")[1];
  if (payload === undefined) return undefined;
  try {
    const claims: unknown = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(payload.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
          c.charCodeAt(0),
        ),
      ),
    );
    const value = (claims as Record<string, unknown> | null)?.[name];
    return typeof value === "string" && value !== "" ? value : undefined;
  } catch {
    return undefined;
  }
};

/** The `sub` claim of a Google ID token TruSphere accepted; undefined when it has none. */
const googleSubject = (idToken: string) => jwtClaim(idToken, "sub");

/**
 * The binding row a binding token names (its `jti`). TruSphere keeps one row per person and key
 * and mints every renewal's token for it, so a revoked row voids each token that names it.
 */
const bindingId = (token: string) => jwtClaim(token, "jti");

/** The refusal that is about the binding row, not the one token sent. */
const ROW_REVOKED_CODE = "KEV_BINDING_REVOKED";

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

/** What a write of the binding leaves: its account, when it runs out, and its token. */
interface Held {
  readonly account: Option.Option<string>;
  readonly expiresAt: number | null;
  readonly token: string | null;
}
const NOTHING: Held = { account: Option.none(), expiresAt: null, token: null };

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
  // What a consistent read or a clean write saw stored at `generation`.
  let known: (Held & { readonly generation: number }) | null = null;
  const sameAccount = (left: Option.Option<string>, right: Option.Option<string>) =>
    Option.getOrNull(left) === Option.getOrNull(right);
  const listeners = new Set<
    (change: AccountChange, expiresAt: number | null) => Effect.Effect<void>
  >();
  // Each listener is told what the write left, from the write's own result: nothing is read again,
  // so a store that hangs never holds the write, nor an interrupt of it.
  const tell = (change: AccountChange, expiresAt: number | null = null) =>
    Effect.forEach([...listeners], (listener) => Effect.exit(listener(change, expiresAt)), {
      discard: true,
    });

  /** What listeners must hear before `after` is written over what is known now. */
  const foretell = (after: Held | "unknown"): "unknown" | "shorter" | null => {
    if (after === "unknown") return "unknown";
    if (known === null || known.generation !== generation) return "unknown";
    if (!sameAccount(known.account, after.account)) return "unknown";
    return after.expiresAt !== null && known.expiresAt !== null && after.expiresAt < known.expiresAt
      ? "shorter"
      : null;
  };
  const warn = (warning: "unknown" | "shorter" | null, after: Held | "unknown") =>
    warning === null
      ? Effect.void
      : warning === "shorter" && after !== "unknown"
        ? tell(after.account, after.expiresAt)
        : tell("unknown");

  /**
   * Listeners hear first. A detached fiber waits up to `WRITE_WAIT` for the lock, then holds it
   * until the store's calls settle; the caller waits up to `WRITE_WAIT` in all. A write unsettled by
   * then is always told as "unknown" (a lease may be granted since the last one), caller or not.
   * `onlyIf` drops it unless still at that generation.
   */
  const mutate = <E>(
    write: Effect.Effect<Held | "unknown", E>,
    after: Held | "unknown",
    onlyIf?: number,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const first = onlyIf !== undefined && onlyIf !== generation ? null : foretell(after);
        yield* warn(first, after);
        const locked = Effect.gen(function* () {
          if (onlyIf !== undefined && onlyIf !== generation) return "dropped" as const;
          // Judged again: a write that ran while this one waited may have changed what is known.
          const late = foretell(after);
          if (first !== "unknown" && late !== null && late !== first) yield* warn(late, after);
          known = null;
          const began = ++generation;
          const exit = yield* Effect.exit(write);
          const settledClean = generation === began;
          generation += 1;
          const left = Exit.isSuccess(exit) ? exit.value : "unknown";
          if (settledClean && left !== "unknown") known = { ...left, generation };
          yield* left === "unknown" ? tell("unknown") : tell(left.account, left.expiresAt);
          if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
          return "written" as const;
        }).pipe(Effect.ensuring(writeLock.release(1)));
        const settled = yield* Effect.forkDetach(
          writeLock.take(1).pipe(
            Effect.timeoutOption(WRITE_WAIT),
            Effect.flatMap((taken) =>
              Option.isSome(taken) ? locked : Effect.succeed("unsettled" as const),
            ),
          ),
          { startImmediately: true },
        );
        const watched = yield* Effect.forkDetach(
          Fiber.await(settled).pipe(
            Effect.timeoutOption(WRITE_WAIT),
            Effect.tap((done) =>
              Effect.suspend(() =>
                Option.isNone(done) ||
                (Exit.isSuccess(done.value) && done.value.value === "unsettled")
                  ? tell("unknown")
                  : Effect.void,
              ),
            ),
          ),
          { startImmediately: true },
        );
        const done = yield* restore(Fiber.join(watched));
        return Option.isNone(done) ? ("unsettled" as const) : yield* done.value;
      }),
    );
  const noteKnown = (at: number, held: Held) =>
    Effect.sync(() => {
      if (at === generation) known = { ...held, generation: at };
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

  const held = (binding: typeof StoredBinding.Type): Held => ({
    account: Option.some(fingerprint(binding)),
    expiresAt: binding.expiresAt,
    token: binding.token,
  });

  const store = (binding: typeof StoredBinding.Type, onlyIf?: number) =>
    encodeStored(binding).pipe(
      Effect.flatMap((json) =>
        mutate(
          secrets.set(BINDING_SECRET, encoder.encode(json)).pipe(Effect.as(held(binding))),
          held(binding),
          onlyIf,
        ),
      ),
    );

  // Fingerprints of tokens TruSphere refused, and binding rows it revoked: never signed with again,
  // whatever the disk holds.
  const refused = new Set<string>();
  const revokedRows = new Set<string>();
  const tokenId = (token: string) => bytesToHex(sha256(encoder.encode(token)));
  const isRefused = (token: string) => {
    const row = bindingId(token);
    return refused.has(tokenId(token)) || (row !== undefined && revokedRows.has(row));
  };
  const remember = (kept: Set<string>, id: string) => {
    kept.delete(id);
    kept.add(id);
    for (const oldest of kept) {
      if (kept.size <= REFUSED_KEPT) break;
      kept.delete(oldest);
    }
  };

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

  /**
   * Removes the binding, told to listeners first. With `token`, a token TruSphere refused, with
   * `code` why: it is never signed with again, and removed only while it is the token stored, or,
   * when `code` says the row was revoked, any token naming that row (a renewal's); checked as part
   * of the write, and nothing at all when known not to be. A check that can't read the token fails.
   */
  const drop = (token?: string, code?: string) =>
    Effect.suspend(() => {
      const remove = secrets.remove(BINDING_SECRET).pipe(Effect.as(NOTHING));
      if (token === undefined) return mutate(remove, NOTHING);
      remember(refused, tokenId(token));
      const row = code === ROW_REVOKED_CODE ? bindingId(token) : undefined;
      if (row !== undefined) remember(revokedRows, row);
      const covers = (other: string | null) =>
        other !== null && (other === token || (row !== undefined && bindingId(other) === row));
      if (known !== null && known.generation === generation && !covers(known.token))
        return Effect.succeed("dropped" as const);
      return mutate(
        storedToken.pipe(
          Effect.flatMap((stored) =>
            covers(stored) ? remove : Effect.succeed<Held | "unknown">("unknown"),
          ),
        ),
        NOTHING,
      );
    });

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
    // The deadline covers the body too: 200 headers whose body never comes are unreachable.
    const result = yield* http.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.flatMap((response) => answer(response, now, input)),
      Effect.timeout("15 seconds"),
      Effect.option,
    );
    if (Option.isNone(result)) {
      yield* Effect.logWarning("binding this server for Kev through TruSphere failed", {
        renewing: input.renewing !== undefined,
        reason: "unreachable",
      });
      return failed("unreachable") as PostBindResult;
    }
    return result.value;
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

  // ── Remote binds ────────────────────────────────────────────────────────────────────────────
  // TruSphere revokes another person's row on this key as it binds (`key_rebound`), so a bind it
  // answers must also be the one written: one at a time, from the generation check to the store.
  const bindLock = yield* Semaphore.make(1);
  const pubkeyOf = (key: Uint8Array) => bytesToHex(schnorr.getPublicKey(key));

  // A write under way, waited for up to `WRITE_WAIT`, as `consistent` does.
  const settling = Effect.suspend(() =>
    generation % 2 === 1
      ? writeLock.withPermit(Effect.void).pipe(Effect.timeoutOption(WRITE_WAIT))
      : Effect.void,
  );

  /**
   * Runs `post` under `bindLock` (waited for up to `BIND_LOCK_WAIT`) only while the binding is at
   * `onlyIf` and no write is unsettled, then stores its answer only while the generation seen then
   * and the signing key hold. An outcome TruSphere may have acted on that isn't written is told as
   * "unknown", unless what is known is already `account`.
   */
  const remoteBind = (input: {
    readonly key: Uint8Array;
    readonly account: string;
    readonly onlyIf: number | undefined;
    readonly post: Effect.Effect<PostBindResult>;
  }) =>
    Effect.uninterruptibleMask((restore) =>
      restore(
        settling.pipe(Effect.andThen(bindLock.take(1).pipe(Effect.timeoutOption(BIND_LOCK_WAIT)))),
      ).pipe(
        Effect.flatMap((taken) =>
          Option.isNone(taken)
            ? Effect.succeed(failed("failed"))
            : Effect.gen(function* () {
                if (input.onlyIf !== undefined && input.onlyIf !== generation)
                  return { _tag: "superseded" } as KevBindOutcome;
                // A write still unsettled leaves unknown what TruSphere would replace: send nothing.
                if (generation % 2 === 1) return failed("failed");
                const at = generation;
                const ambiguous = Effect.suspend(() =>
                  known !== null &&
                  known.generation === generation &&
                  Option.getOrNull(known.account) === input.account
                    ? Effect.void
                    : tell("unknown"),
                );
                const result = yield* restore(input.post).pipe(Effect.onInterrupt(() => ambiguous));
                if (result._tag === "failed") {
                  const { reason, status } = result.failure;
                  if (reason !== "refused" || status === undefined || status < 400)
                    yield* ambiguous;
                  return result as KevBindOutcome;
                }
                const key = yield* relayKey.pipe(Effect.orElseSucceed(() => Option.none()));
                const written =
                  Option.isSome(key) && pubkeyOf(key.value) === pubkeyOf(input.key)
                    ? yield* restore(store(result.binding, at))
                    : "dropped";
                if (written === "written")
                  return { _tag: "bound", expiresAt: result.binding.expiresAt } as const;
                // An unsettled write has told "unknown" itself.
                if (written === "dropped") yield* ambiguous;
                return written === "dropped" && input.onlyIf !== undefined
                  ? ({ _tag: "superseded" } as const)
                  : failed("failed");
              }).pipe(Effect.ensuring(bindLock.release(1))),
        ),
      ),
    );

  const bind: KevBinding["Service"]["bind"] = Effect.fn("KevBinding.bind")(function* (idToken) {
    const base = yield* currentBase;
    if (base === null) return failed("no-trusphere-url");
    const key = yield* relayKey;
    if (Option.isNone(key)) return failed("no-relay-key");
    const subject = googleSubject(idToken);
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
            subject,
          }),
        ),
      );
    return yield* remoteBind({
      key: key.value,
      account: fingerprint({ base, pubkey: pubkeyOf(key.value), source: "google", subject }),
      onlyIf: undefined,
      post: Effect.gen(function* () {
        const result = yield* attempt(true);
        // A TruSphere that predates device labels refuses the unknown key; bind without it.
        if (
          result._tag === "failed" &&
          result.failure.code === "KEV_INVALID_REQUEST" &&
          device !== undefined
        )
          return yield* attempt(false);
        return result;
      }).pipe(Effect.orElseSucceed(() => failed("failed") as PostBindResult)),
    });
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
      const subject = attestedSubject(attestation.success);
      return yield* remoteBind({
        key: key.value,
        account: fingerprint({ base, pubkey: pubkeyOf(key.value), source: "relay", subject }),
        onlyIf,
        post: postBind({
          base,
          key: key.value,
          body: encoder.encode(body),
          source: "relay",
          subject,
        }),
      });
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
      const usable = binding !== null && binding.state === "bound" && !isRefused(binding.token);
      return noteKnown(
        at,
        usable ? held(binding) : { ...NOTHING, token: binding === null ? null : binding.token },
      ).pipe(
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
   * first, once: stored only if nothing was written since that read, or removed when dead while its
   * token is still the one stored; then the binding is read again and judged afresh before anything
   * is signed, and nothing is signed while that write is unsettled.
   */
  // The headers this binding signed, for `forget`.
  const signed = new WeakSet<object>();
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
      if (
        binding.base !== base ||
        binding.pubkey !== pubkey ||
        binding.expiresAt <= now ||
        isRefused(binding.token)
      ) {
        return Option.none<Readonly<Record<string, string>>>();
      }
      yield* noteKnown(read.generation, held(binding));
      // A relay binding renews with a fresh attestation instead (TeamRelay's renewal).
      if (mayRenew && binding.source !== "relay" && binding.expiresAt - now < RENEW_WITHIN_MILLIS) {
        const result = yield* postBind({
          base,
          key: key.value,
          body: encoder.encode("{}"),
          renewing: binding.token,
          subject: binding.subject,
        }).pipe(Effect.catchCause(() => Effect.succeed(failed("unreachable") as PostBindResult)));
        // TruSphere no longer accepts a dead one: no binding, told to listeners, nothing signed.
        const written =
          result._tag === "bound"
            ? yield* store(result.binding, read.generation)
            : result.failure.code !== undefined && DEAD_BINDING_CODES.has(result.failure.code)
              ? yield* drop(binding.token, result.failure.code)
              : "dropped";
        if (written === "unsettled") return Option.none<Readonly<Record<string, string>>>();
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
      signed.add(headers);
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

  const forget: KevBinding["Service"]["forget"] = (signedWith, code) =>
    Effect.suspend(() => {
      if (signedWith === undefined) return drop();
      if (!signed.has(signedWith)) return Effect.void;
      return drop(signedWith["x-kev-binding"], code);
    }).pipe(
      Effect.asVoid,
      Effect.catchCause(() => Effect.logWarning("forgetting this server's Kev binding failed")),
      Effect.withSpan("KevBinding.forget"),
    );

  const snapshot: KevBinding["Service"]["snapshot"] = consistent(
    current.pipe(
      Effect.map(({ binding }): Held =>
        // An expired or refused binding authorizes nothing, so it names no one until bound again.
        binding === null
          ? NOTHING
          : binding.state !== "bound" || isRefused(binding.token)
            ? { ...NOTHING, token: binding.token }
            : held(binding),
      ),
      // A binding that can't be read names no one, and what is stored stays unknown.
      Effect.option,
    ),
  ).pipe(
    Effect.tap(({ value, generation }) =>
      Option.isSome(value) ? noteKnown(generation, value.value) : Effect.void,
    ),
    Effect.map(({ value, generation }) => ({
      account: Option.flatMap(value, (read) => read.account),
      expiresAt: Option.isSome(value) ? value.value.expiresAt : null,
      generation,
    })),
    Effect.withSpan("KevBinding.snapshot"),
  );

  const account: KevBinding["Service"]["account"] = snapshot.pipe(
    Effect.map(({ account }) => account),
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.withSpan("KevBinding.account"),
  );

  // A new generation, told as unknown, so whatever was authorized for the binding as it was ends at
  // once instead of at the next poll. Not under the lock, which a write stalled on disk can hold; it
  // stays odd while one runs.
  const invalidate = Effect.uninterruptible(
    Effect.suspend(() => {
      generation += 2;
      known = null;
      return tell("unknown");
    }),
  ).pipe(Effect.withSpan("KevBinding.invalidate"));

  const replaceKey: KevBinding["Service"]["replaceKey"] = (remove) =>
    mutate(remove.pipe(Effect.as("unknown" as const)), "unknown").pipe(
      Effect.map((outcome) => outcome === "written"),
      Effect.withSpan("KevBinding.replaceKey"),
    );

  // Another TruSphere URL names another account (or none).
  let lastBase = yield* currentBase.pipe(Effect.orElseSucceed(() => null));
  const settingsChanges = yield* settings.subscribeChanges;
  yield* settingsChanges.pipe(
    Stream.runForEach((next) =>
      Effect.suspend(() => {
        const base = truSphereBase(next.teamRelayTruSphereUrl);
        if (base === lastBase) return Effect.void;
        lastBase = base;
        return invalidate;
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
    replaceKey,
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
        "The Hub isn't connected to TruSphere. Connect it in Settings → Messaging.",
      forget: binding.forget,
    });
  }),
);
