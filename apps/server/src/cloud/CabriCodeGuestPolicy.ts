/**
 * What the org of this machine allows of its guest links, asked from the cloud it is linked to. A
 * machine that is linked to none answers to nobody, and allows them all.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CABRICODE_DEFAULT_GUEST_POLICY,
  CabriCodeGuestPolicy as GuestPolicy,
  CabriCodeOrg,
} from "@t3tools/contracts/cabricodeCloud";
import { GUEST_SHARE_TTL_MS, GuestShareCreateError } from "@t3tools/contracts/guestShare";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { readRelayConnection } from "./config.ts";

const CACHE_SECRET = "cabricode-guest-policy";
const REQUEST_TIMEOUT = "10 seconds";
/** How old an answer may be when a guest writes, so that guests cannot make us ask each time. */
const GUEST_MAX_AGE_MS = 60_000;
const HOUR_MS = 3_600_000;

const OrgList = Schema.Struct({
  orgs: Schema.Array(Schema.Struct({ id: CabriCodeOrg.fields.id })),
});
const Refusal = Schema.Struct({ _tag: Schema.String });
/** What the cloud last said, and a hash of the link that it said it to. */
const Cached = Schema.fromJsonString(Schema.Struct({ link: Schema.String, policy: GuestPolicy }));
const encodeCached = Schema.encodeEffect(Cached);
const decodeCached = Schema.decodeUnknownOption(Cached);

class GuestPolicyUnreadableError extends Schema.TaggedError<GuestPolicyUnreadableError>()(
  "GuestPolicyUnreadableError",
  { status: Schema.Number },
) {
  override get message(): string {
    return `The cloud did not say which guest links are allowed (${this.status}).`;
  }
}

const refused = (detail: string) => new GuestShareCreateError({ reason: "disabled", detail });

interface GuestLinkGate {
  /** Opens a link, for as long as the org allows, or refuses. One at a time, so that none slips by. */
  readonly open: <A, E, R>(
    threadId: ThreadId,
    create: (ttlMs: number) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | GuestShareCreateError, R>;
  /** Whether guests may write in the conversations they were invited to. */
  readonly guestsMayWrite: Effect.Effect<boolean>;
}

export class CabriCodeGuestPolicy extends Context.Reference<GuestLinkGate>(
  "t3/cloud/CabriCodeGuestPolicy",
  {
    defaultValue: () => ({
      open: (_threadId, create) => create(GUEST_SHARE_TTL_MS),
      guestsMayWrite: Effect.succeed(true),
    }),
  },
) {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const httpClient = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const sql = yield* SqlClient.SqlClient;
  const opening = yield* Semaphore.make(1);
  const loading = yield* Semaphore.make(1);
  let known: (typeof Cached.Type & { readonly at: number }) | null = null;

  const ask = Effect.fn("CabriCodeGuestPolicy.ask")(function* (connection: {
    readonly url: string;
    readonly environmentCredential: string;
  }) {
    const get = (path: string) =>
      httpClient.execute(
        HttpClientRequest.get(new URL(path, connection.url)).pipe(
          HttpClientRequest.bearerToken(connection.environmentCredential),
        ),
      );
    const listed = yield* get("/v1/orgs");
    // T3 Connect, which has no orgs, or else a cloud from before this route.
    if (listed.status === 404) return CABRICODE_DEFAULT_GUEST_POLICY;
    const { orgs } = yield* HttpClientResponse.filterStatusOk(listed).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(OrgList)),
    );
    // A machine's credential reaches the one org it is linked in, unless that is suspended.
    if (!orgs[0]) return yield* new GuestPolicyUnreadableError({ status: listed.status });
    const answer = yield* get(`/v1/orgs/${encodeURIComponent(orgs[0].id)}/guest-policy`);
    if (answer.status === 404) {
      const refusal = yield* HttpClientResponse.schemaBodyJson(Refusal)(answer).pipe(Effect.option);
      return Option.isNone(refusal)
        ? CABRICODE_DEFAULT_GUEST_POLICY
        : yield* new GuestPolicyUnreadableError({ status: answer.status });
    }
    return yield* HttpClientResponse.filterStatusOk(answer).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(GuestPolicy)),
    );
  }, Effect.timeout(REQUEST_TIMEOUT));

  /** Null when this link was never answered: then nobody knows what the org allows. */
  const load = Effect.fn("CabriCodeGuestPolicy.load")(function* (maxAgeMs: number) {
    const connection = yield* readRelayConnection.pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    );
    if (connection === null) return CABRICODE_DEFAULT_GUEST_POLICY;
    // Not another org's answer, after the machine was linked again.
    const link = yield* digest
      .digest(
        Digest.sha256,
        new TextEncoder().encode(`${connection.url}\n${connection.environmentCredential}`),
      )
      .pipe(Effect.map(Base64Url.encode), Effect.orDie);
    const now = yield* Clock.currentTimeMillis;
    if (known?.link === link && now - known.at < maxAgeMs) return known.policy;
    const asked = yield* ask(connection).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Could not ask which guest links the organization allows", { cause }),
      ),
      Effect.option,
    );
    if (Option.isSome(asked)) {
      const policy = asked.value;
      known = { link, policy, at: now };
      yield* encodeCached({ link, policy }).pipe(
        Effect.flatMap((text) => secrets.set(CACHE_SECRET, new TextEncoder().encode(text))),
        Effect.catch((cause) =>
          Effect.logWarning("Could not save which guest links the organization allows", { cause }),
        ),
      );
      return policy;
    }
    if (known?.link !== link) {
      const saved = yield* secrets.get(CACHE_SECRET).pipe(
        Effect.map(Option.flatMap((bytes) => decodeCached(new TextDecoder().decode(bytes)))),
        Effect.orElseSucceed(() => Option.none()),
      );
      known =
        Option.isSome(saved) && saved.value.link === link ? { ...saved.value, at: now } : null;
    }
    // Asks again only once this is as old as an answer may be.
    if (known) known = { ...known, at: now };
    return known?.policy ?? null;
  }, loading.withPermits(1));

  /** The links that still open something, but not the one this conversation is about to replace. */
  const countOpen = Effect.fn("CabriCodeGuestPolicy.countOpen")(
    function* (threadId: ThreadId) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const [row] = yield* sql<{ readonly total: number }>`
        SELECT COUNT(*) AS total
        FROM orchestration_v2_projection_threads
        WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END IS NOT NULL
          AND thread_id <> ${threadId}
          AND json_extract(payload_json, '$.guestShare.expiresAt') > ${now}
          AND json_extract(payload_json, '$.archivedAt') IS NULL
          AND deleted_at IS NULL
      `;
      return row?.total ?? 0;
    },
    Effect.tapError((cause) => Effect.logWarning("Could not count the guest links", { cause })),
    Effect.mapError(() => refused("The guest links on this machine could not be counted.")),
  );

  const open: GuestLinkGate["open"] = Effect.fn("CabriCodeGuestPolicy.open")(function* (
    threadId,
    create,
  ) {
    const policy = yield* load(0);
    if (policy === null) {
      return yield* refused(
        "Your organization decides about guest links, and its server did not answer. Try again later.",
      );
    }
    if (!policy.allowGuestLinks) {
      return yield* refused("Your organization does not allow guest links.");
    }
    const { maxGuestLinksPerEnv: max, maxGuestLinkHours: hours } = policy;
    if (max !== null && (yield* countOpen(threadId)) >= max) {
      return yield* refused(
        `Your organization allows ${max} open guest ${max === 1 ? "link" : "links"} on each machine. Stop one first.`,
      );
    }
    return yield* create(
      hours === null ? GUEST_SHARE_TTL_MS : Math.min(hours * HOUR_MS, GUEST_SHARE_TTL_MS),
    );
  }, opening.withPermits(1));

  return CabriCodeGuestPolicy.of({
    open,
    guestsMayWrite: load(GUEST_MAX_AGE_MS).pipe(
      Effect.map(
        (policy) =>
          policy !== null && policy.allowGuestLinks && policy.maxGuestPermission === "prompt",
      ),
    ),
  });
});

export const layer = Layer.effect(CabriCodeGuestPolicy, make);
