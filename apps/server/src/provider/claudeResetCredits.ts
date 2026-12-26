import type {
  ProviderConsumeResetCreditOutcome,
  ServerProviderResetCreditOption,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
} from "@t3tools/contracts/providerUsageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

const API_BASE = "https://api.anthropic.com";
const PROGRAM = "cedar_ember";
const GRANT_ID = /^[a-z0-9_-]{1,40}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const COMPLETE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const Credentials = Schema.Struct({
  claudeAiOauth: Schema.optional(Schema.Struct({ accessToken: Schema.optional(Schema.String) })),
});
const Config = Schema.Struct({
  oauthAccount: Schema.optional(
    Schema.Struct({
      organizationUuid: Schema.optional(Schema.String),
      accountUuid: Schema.optional(Schema.Unknown),
    }),
  ),
});
const Grant = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(GRANT_ID)),
  resets_left: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ends_at: Schema.optional(Schema.NullOr(Schema.String)),
  paused: Schema.optional(Schema.Boolean),
  usable_now: Schema.optional(Schema.Boolean),
  clears: Schema.optional(Schema.Array(Schema.Unknown)),
  type: Schema.optional(Schema.Unknown),
  gives_back_weekly: Schema.optional(Schema.Boolean),
});
const decodeGrant = Schema.decodeUnknownOption(Grant);
const CedarEmber = Schema.Struct({
  eligible: Schema.Boolean,
  grants: Schema.optional(Schema.Array(Schema.Unknown)),
  next_grant_id: Schema.optional(Schema.NullOr(Schema.String)),
});
const UsageResponse = Schema.Struct({
  cedar_ember: Schema.optional(Schema.NullOr(Schema.Unknown)),
});
const decodeCedarEmber = Schema.decodeUnknownOption(CedarEmber);
const ClaimResponse = Schema.Struct({
  result: Schema.Literals([
    "reset",
    "already_used",
    "not_limited",
    "cooldown",
    "ineligible",
    "unavailable",
  ]),
});

const RESET_CREDIT_FAILURES = {
  malformedCredit: "Claude returned a malformed reset credit.",
  loginUnreadable: "Claude could not read its login.",
  accountUnreadable: "Claude could not read its account.",
  signedOut: "Sign in to Claude again to redeem resets.",
  rateLimited: "Claude is rate limiting resets. Try again soon.",
  coolingDown: "Claude resets are cooling down. Try again later.",
  unconfirmed:
    "Claude could not confirm the reset. If you are still limited in a moment, try again.",
  requestFailed: "Claude could not redeem the reset.",
} as const;

class ClaudeResetCreditError extends Schema.TaggedError<ClaudeResetCreditError>()(
  "ClaudeResetCreditError",
  {
    reason: Schema.Literals(
      Object.keys(RESET_CREDIT_FAILURES) as Array<keyof typeof RESET_CREDIT_FAILURES>,
    ),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return RESET_CREDIT_FAILURES[this.reason];
  }
}

const isClaudeResetCreditError = Schema.is(ClaudeResetCreditError);

/** Retry unanswered or unconfirmed claims with the same request ID. */
export const isSettledClaudeResetCreditFailure = (error: unknown) =>
  isClaudeResetCreditError(error) &&
  error.reason !== "requestFailed" &&
  error.reason !== "unconfirmed";

/** The time a complete, real timestamp names, when that is still ahead. */
const futureTimestampMs = (value: string, nowMs: number) => {
  if (!COMPLETE_TIMESTAMP.test(value)) return undefined;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const at = Date.parse(value);
  return at > nowMs && Date.UTC(year!, month! - 1, day!) <= Date.UTC(year!, month!, 0)
    ? at
    : undefined;
};

// Claude Code's own grouping: a grant that gives back weekly usage is a Fable reset, else its
// declared type, else what it clears.
const RESET_KINDS = {
  session: { label: "5-hour reset", description: "Refills your 5-hour limit." },
  weekly: { label: "Weekly reset", description: "Refills your weekly limit." },
  fable: {
    label: "Fable reset",
    description:
      "Refills your Fable allowance and gives back what Fable used on your weekly limit. It doesn't reset your whole week.",
  },
  full: { label: "Full reset", description: "Refills your 5-hour and weekly limits." },
} as const;
type ResetKind = keyof typeof RESET_KINDS;

const grantKind = (grant: typeof Grant.Type): ResetKind => {
  if (grant.gives_back_weekly) return "fable";
  if (grant.type === "session" || grant.type === "weekly" || grant.type === "full") {
    return grant.type;
  }
  const clears = grant.clears ?? [];
  const session = clears.includes("five_hour");
  const other = clears.some((limit) => limit !== "five_hour");
  return session && !other ? "session" : other && !session ? "weekly" : "full";
};

interface UsableGrants {
  readonly grants: ReadonlyArray<typeof Grant.Type>;
  readonly nextGrantId: string | null | undefined;
}

/** `undefined` when the block says nothing about the account. */
const usableGrants = (block: unknown): UsableGrants | "ineligible" | undefined => {
  const parsed = decodeCedarEmber(block);
  if (Option.isNone(parsed)) return undefined;
  if (!parsed.value.eligible) return "ineligible";
  return {
    grants: (parsed.value.grants ?? [])
      .flatMap((raw) => Option.toArray(decodeGrant(raw)))
      .filter((grant) => !grant.paused && grant.usable_now),
    nextGrantId: parsed.value.next_grant_id,
  };
};

// Claude names the grant a plain redeem spends. Only an earlier answer can outlive that grant,
// and then the first one still redeemable stands in so the others stay on offer.
const grantsToContract = (
  { grants, nextGrantId }: UsableGrants,
  nowMs: number,
  retained = false,
): { readonly credits: ServerProviderResetCredits; readonly validUntilMs: number } => {
  let validUntilMs = Infinity;
  const live = grants.filter((grant) => {
    if (grant.ends_at == null) return true;
    const endsAtMs = futureTimestampMs(grant.ends_at, nowMs);
    if (endsAtMs === undefined) return false;
    if (endsAtMs < validUntilMs) validUntilMs = endsAtMs;
    return true;
  });
  const next =
    live.find((grant) => grant.id === nextGrantId) ??
    (retained ? live.find((grant) => grant.resets_left > 0) : undefined);
  const expiresAt = (grant: typeof Grant.Type | undefined) => {
    const at = grant?.ends_at ? DateTime.make(grant.ends_at) : Option.none();
    return Option.isSome(at) ? DateTime.formatIso(at.value) : undefined;
  };
  const byKind = new Map<ResetKind, Array<typeof Grant.Type>>();
  for (const grant of live) {
    if (grant.resets_left === 0) continue;
    const kind = grantKind(grant);
    const sameKind = byKind.get(kind);
    if (sameKind) sameKind.push(grant);
    else byKind.set(kind, [grant]);
  }
  const options = (Object.keys(RESET_KINDS) as Array<ResetKind>).flatMap(
    (kind): Array<ServerProviderResetCreditOption> => {
      const sameKind = byKind.get(kind);
      const target = sameKind?.[0];
      if (!sameKind || !target) return [];
      const optionExpiresAt = expiresAt(target);
      return [
        {
          creditId: target.id,
          ...RESET_KINDS[kind],
          availableCount: sameKind.reduce((sum, grant) => sum + grant.resets_left, 0),
          ...(optionExpiresAt ? { expiresAt: optionExpiresAt } : {}),
        },
      ];
    },
  );
  const nextExpiresAt = expiresAt(next);
  return {
    credits: {
      availableCount: next ? live.reduce((sum, grant) => sum + grant.resets_left, 0) : 0,
      ...(nextExpiresAt ? { nextExpiresAt } : {}),
      ...(next ? { nextCreditId: next.id } : {}),
      ...(next ? { options } : {}),
    },
    validUntilMs,
  };
};

const readJson = Effect.fn("claudeResetCredits.readJson")(function* <S extends Schema.Top>(
  schema: S,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed("{}") : Effect.fail(error),
    }),
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(schema))),
  );
});

const readAccessToken = Effect.fn("claudeResetCredits.readAccessToken")(function* (
  configDir: string,
) {
  if ((yield* HostProcess.Platform) === "darwin") return undefined;
  const path = yield* Path.Path;
  const credentials = yield* readJson(Credentials, path.join(configDir, ".credentials.json"));
  return credentials.claudeAiOauth?.accessToken?.trim() || undefined;
});

const withClaudeHeaders = (token: string, version: string) =>
  HttpClientRequest.setHeaders({
    authorization: `Bearer ${token}`,
    "anthropic-beta": "oauth-2025-04-20",
    "user-agent": `claude-cli/${version} (external, cli)`,
  });

// Covers reading the sign-in and the request together.
const READ_BUDGET = Duration.seconds(10);
const MIN_RATE_LIMIT_WAIT_MS = 5 * 60_000;
const MAX_RATE_LIMIT_WAIT_MS = 60 * 60_000;

export type ClaudeResetCreditsReading = Pick<
  ServerProviderUsageLimits,
  "resetCredits" | "noResetCredits" | "resetCreditsReadAt"
>;

/** Claude's answer for one sign-in. `credits` holds until `validUntilMs`, when a grant expires. */
interface KeptAnswer {
  readonly token: string;
  readonly attempts: number;
  readonly readAt: string;
  readonly answer:
    | "ineligible"
    | (UsableGrants & {
        readonly credits: ServerProviderResetCredits;
        readonly validUntilMs: number;
      });
}

/**
 * Reads the account's reset credits. When Claude does not answer (rate limit, outage, timeout),
 * its last answer to the same sign-in stands, minus what has expired, until a redemption starts.
 * A rate-limited sign-in is not asked again for as long as Claude says, five minutes to an hour.
 */
export const makeClaudeResetCreditsReader = Effect.fn("makeClaudeResetCreditsReader")(function* (
  configDir: string,
  redemptionAttempts: Effect.Effect<number>,
) {
  const lastAnswer = yield* Ref.make<KeptAnswer | undefined>(undefined);
  const rateLimit = yield* Ref.make<
    { readonly token: string; readonly untilMs: number } | undefined
  >(undefined);

  // A reading carries the time Claude gave it: the usage windows it is published with can be older.
  return Effect.fn("readClaudeResetCredits")(function* (version: string) {
    const startedAt = yield* Clock.currentTimeMillis;
    const token = yield* readAccessToken(configDir).pipe(
      Effect.timeout(READ_BUDGET),
      Effect.orElseSucceed(() => undefined),
    );
    if (!token) return undefined;
    const attempts = yield* redemptionAttempts;
    const client = yield* HttpClient.HttpClient;
    const sentAt = yield* Clock.currentTimeMillis;
    const limited = yield* Ref.get(rateLimit);
    const fetched =
      limited?.token === token && sentAt < limited.untilMs
        ? ("unanswered" as const)
        : yield* Effect.gen(function* () {
            const response = yield* client.execute(
              HttpClientRequest.get(`${API_BASE}/api/oauth/usage`, {
                urlParams: { cedar_ember: "1", skip_spend: "1" },
              }).pipe(withClaudeHeaders(token, version)),
            );
            if (response.status === 429) {
              const retryAfterMs = Number(response.headers["retry-after"]) * 1000;
              yield* Ref.set(rateLimit, {
                token,
                untilMs:
                  sentAt +
                  Math.min(
                    Math.max(retryAfterMs || 0, MIN_RATE_LIMIT_WAIT_MS),
                    MAX_RATE_LIMIT_WAIT_MS,
                  ),
              });
              return "unanswered" as const;
            }
            if (response.status >= 500) return "unanswered" as const;
            // Any other refusal, such as a revoked sign-in, ends what the last answer offered.
            return yield* HttpClientResponse.filterStatusOk(response).pipe(
              Effect.flatMap(HttpClientResponse.schemaBodyJson(UsageResponse)),
              Effect.map((body) => usableGrants(body.cedar_ember)),
              Effect.orElseSucceed(() => undefined),
            );
          }).pipe(
            Effect.timeout(Duration.subtract(READ_BUDGET, Duration.millis(sentAt - startedAt))),
            Effect.orElseSucceed(() => "unanswered" as const),
          );
    const nowMs = yield* Clock.currentTimeMillis;
    if (fetched === "unanswered") {
      const last = yield* Ref.get(lastAnswer);
      if (!last || last.token !== token || last.attempts !== (yield* redemptionAttempts)) {
        return undefined;
      }
      if (last.answer === "ineligible") {
        return {
          noResetCredits: true,
          resetCreditsReadAt: last.readAt,
        } satisfies ClaudeResetCreditsReading;
      }
      let answer = last.answer;
      if (nowMs >= answer.validUntilMs) {
        answer = { ...answer, ...grantsToContract(answer, nowMs, true) };
        yield* Ref.set(lastAnswer, { ...last, answer });
      }
      return {
        resetCredits: answer.credits,
        resetCreditsReadAt: last.readAt,
      } satisfies ClaudeResetCreditsReading;
    }
    if (fetched === undefined) {
      yield* Ref.set(lastAnswer, undefined);
      return undefined;
    }
    const answer =
      fetched === "ineligible" ? fetched : { ...fetched, ...grantsToContract(fetched, nowMs) };
    const readAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    yield* Ref.set(lastAnswer, { token, attempts, readAt, answer });
    return (
      answer === "ineligible"
        ? { noResetCredits: true, resetCreditsReadAt: readAt }
        : { resetCredits: answer.credits, resetCreditsReadAt: readAt }
    ) satisfies ClaudeResetCreditsReading;
  });
});

export const readClaudeOauthAccount = (accountConfigPath: string) =>
  readJson(Config, accountConfigPath).pipe(
    Effect.map((config) => config.oauthAccount),
    Effect.orElseSucceed(() => undefined),
  );

export const readClaudeOrganizationId = (accountConfigPath: string) =>
  readClaudeOauthAccount(accountConfigPath).pipe(
    Effect.map((account) => account?.organizationUuid?.trim() || undefined),
  );

export const claudeAccountConfigPath = Effect.fn("claudeAccountConfigPath")(function* (
  configDir: string | undefined,
) {
  const path = yield* Path.Path;
  return configDir
    ? path.join(configDir, ".claude.json")
    : path.join(yield* HostProcess.HomeDirectory, ".claude.json");
});

const CLAIM_OUTCOMES = {
  reset: "reset",
  not_limited: "nothingToReset",
  already_used: "alreadyRedeemed",
  ineligible: "noCredit",
} as const satisfies Record<string, ProviderConsumeResetCreditOutcome>;

/** requestId is the claim's idempotency key. */
export const consumeClaudeResetCredit = Effect.fn("consumeClaudeResetCredit")(function* (input: {
  readonly configDir: string;
  readonly accountConfigPath: string;
  readonly version: string;
  readonly grantId: string;
  readonly requestId: string;
}) {
  if (!GRANT_ID.test(input.grantId) || !REQUEST_ID.test(input.requestId)) {
    return yield* new ClaudeResetCreditError({ reason: "malformedCredit" });
  }
  const token = yield* readAccessToken(input.configDir).pipe(
    Effect.mapError((cause) => new ClaudeResetCreditError({ reason: "loginUnreadable", cause })),
  );
  const config = yield* readJson(Config, input.accountConfigPath).pipe(
    Effect.mapError((cause) => new ClaudeResetCreditError({ reason: "accountUnreadable", cause })),
  );
  const organization = config.oauthAccount?.organizationUuid?.trim();
  if (!token || !organization) {
    return yield* new ClaudeResetCreditError({ reason: "signedOut" });
  }
  const client = yield* HttpClient.HttpClient;
  const response = yield* client
    .execute(
      HttpClientRequest.post(
        new URL(
          `/api/organizations/${encodeURIComponent(organization)}/reset_rate_limits`,
          API_BASE,
        ),
      ).pipe(
        withClaudeHeaders(token, input.version),
        HttpClientRequest.bodyJsonUnsafe({
          program: PROGRAM,
          grant_id: input.grantId,
          request_id: input.requestId,
        }),
      ),
    )
    .pipe(
      Effect.timeout("25 seconds"),
      Effect.mapError((cause) => new ClaudeResetCreditError({ reason: "requestFailed", cause })),
    );
  if (response.status === 429) {
    return yield* new ClaudeResetCreditError({ reason: "rateLimited" });
  }
  if (response.status === 401 || response.status === 403) {
    return yield* new ClaudeResetCreditError({ reason: "signedOut" });
  }
  const body = yield* HttpClientResponse.filterStatusOk(response).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(ClaimResponse)),
    Effect.timeout("25 seconds"),
    Effect.mapError((cause) => new ClaudeResetCreditError({ reason: "requestFailed", cause })),
  );
  if (body.result === "cooldown") {
    return yield* new ClaudeResetCreditError({ reason: "coolingDown" });
  }
  // Unknown outcomes retain the request ID so retries address the same claim.
  if (body.result === "unavailable") {
    return yield* new ClaudeResetCreditError({ reason: "unconfirmed" });
  }
  return CLAIM_OUTCOMES[body.result];
});
