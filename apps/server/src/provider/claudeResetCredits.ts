// oxlint-disable-next-line effecttsgo/node-builtin-import -- a synchronous hash for the cache key and file name.
import * as NodeCrypto from "node:crypto";

import type {
  ProviderConsumeResetCreditOutcome,
  ServerProviderResetCreditOption,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { claudeScopedWindowId } from "@t3tools/shared/usageLimits";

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
  limits: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  weekly_scoped_shares: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
});
const decodeCedarEmber = Schema.decodeUnknownOption(CedarEmber);
const ScopedLimit = Schema.Struct({
  kind: Schema.Literal("weekly_scoped"),
  scope: Schema.Struct({
    model: Schema.Struct({ display_name: Schema.String.check(Schema.isNonEmpty()) }),
  }),
});
const decodeScopedLimit = Schema.decodeUnknownOption(ScopedLimit);
const Percent = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }));
const WeeklyShare = Schema.Struct({
  limit_index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  used_percent_of_weekly: Percent,
  allowance_percent_of_weekly: Percent,
});
const decodeWeeklyShare = Schema.decodeUnknownOption(WeeklyShare);
const GRANTS_CACHE_TTL_MS = 2 * 60_000;
const CachedUsage = Schema.fromJsonString(
  Schema.Struct({ at: Schema.Number, key: Schema.String, body: UsageResponse }),
);
const decodeCachedUsage = Schema.decodeEffect(CachedUsage);
const encodeCachedUsage = Schema.encodeEffect(CachedUsage);
const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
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

const isFutureTimestamp = (value: string, nowMs: number) => {
  if (!COMPLETE_TIMESTAMP.test(value)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  return (
    Date.parse(value) > nowMs && Date.UTC(year!, month! - 1, day!) <= Date.UTC(year!, month!, 0)
  );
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

export function claudeResetCreditsToContract(
  block: unknown,
  nowMs: number,
  fablePercent = 0,
): ServerProviderResetCredits | undefined {
  const parsed = decodeCedarEmber(block);
  if (Option.isNone(parsed) || !parsed.value.eligible) return undefined;
  const live = (parsed.value.grants ?? [])
    .flatMap((raw) => Option.toArray(decodeGrant(raw)))
    .filter(
      (grant) =>
        !grant.paused &&
        grant.usable_now &&
        (grant.ends_at == null || isFutureTimestamp(grant.ends_at, nowMs)),
    );
  const next = live.find((grant) => grant.id === parsed.value.next_grant_id);
  const expiresAt = (grant: typeof Grant.Type | undefined) => {
    const at = grant?.ends_at ? DateTime.make(grant.ends_at) : Option.none();
    return Option.isSome(at) ? DateTime.formatIso(at.value) : undefined;
  };
  const byKind = new Map<ResetKind, Array<typeof Grant.Type>>();
  for (const grant of live) {
    if (grant.resets_left === 0) continue;
    const kind = grantKind(grant);
    byKind.set(kind, [...(byKind.get(kind) ?? []), grant]);
  }
  const options = (Object.keys(RESET_KINDS) as Array<ResetKind>).flatMap(
    (kind): Array<ServerProviderResetCreditOption> => {
      const grants = byKind.get(kind);
      const target = grants?.[0];
      if (!grants || !target) return [];
      const optionExpiresAt = expiresAt(target);
      return [
        {
          creditId: target.id,
          ...RESET_KINDS[kind],
          ...(kind === "fable" && fablePercent > 0
            ? {
                description: `Refills your Fable allowance and gives back the ${fablePercent}% of your weekly limit Fable used. It doesn't reset your whole week.`,
              }
            : {}),
          availableCount: grants.reduce((sum, grant) => sum + grant.resets_left, 0),
          ...(optionExpiresAt ? { expiresAt: optionExpiresAt } : {}),
        },
      ];
    },
  );
  const nextExpiresAt = expiresAt(next);
  return {
    availableCount: next ? live.reduce((sum, grant) => sum + grant.resets_left, 0) : 0,
    ...(nextExpiresAt ? { nextExpiresAt } : {}),
    ...(next ? { nextCreditId: next.id } : {}),
    ...(next ? { options } : {}),
  };
}

export type ClaudeWindowShare = NonNullable<ServerProviderUsageWindow["share"]>;

/** Claude caps a model's weekly usage at a share of Weekly, such as Fable at 50%. */
function claudeWeeklySharesByWindowId(
  limits: ReadonlyArray<unknown> | null | undefined,
  shares: ReadonlyArray<unknown> | null | undefined,
): ReadonlyMap<string, ClaudeWindowShare> {
  const byWindowId = new Map<string, ClaudeWindowShare>();
  for (const share of (shares ?? []).flatMap((raw) => Option.toArray(decodeWeeklyShare(raw)))) {
    const limit = decodeScopedLimit(limits?.[share.limit_index]);
    if (Option.isNone(limit)) continue;
    byWindowId.set(claudeScopedWindowId(limit.value.scope.model.display_name), {
      ofWindowId: "seven_day",
      usedPercent: share.used_percent_of_weekly,
      allowancePercent: share.allowance_percent_of_weekly,
    });
  }
  return byWindowId;
}

export interface ClaudeAccountUsage {
  readonly resetCredits: ServerProviderResetCredits | undefined;
  readonly sharesByWindowId: ReadonlyMap<string, ClaudeWindowShare>;
}

const accountUsageFromResponse = (
  body: typeof UsageResponse.Type,
  nowMs: number,
): ClaudeAccountUsage => {
  const sharesByWindowId = claudeWeeklySharesByWindowId(body.limits, body.weekly_scoped_shares);
  const fable = sharesByWindowId.get(claudeScopedWindowId("Fable"));
  return {
    resetCredits: claudeResetCreditsToContract(
      body.cedar_ember,
      nowMs,
      Math.round(fable?.usedPercent ?? 0),
    ),
    sharesByWindowId,
  };
};

export function withClaudeAccountUsage(
  usageLimits: ServerProviderUsageLimits,
  accountUsage: ClaudeAccountUsage | undefined,
): ServerProviderUsageLimits {
  if (!accountUsage) return usageLimits;
  const { resetCredits, sharesByWindowId } = accountUsage;
  return {
    ...usageLimits,
    windows: usageLimits.windows.map((window) => {
      const share = sharesByWindowId.get(window.id);
      return share ? { ...window, share } : window;
    }),
    ...(resetCredits ? { resetCredits } : {}),
  };
}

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

export const claudeResetCreditsCacheFile = (path: Path.Path, stateDir: string, configDir: string) =>
  path.join(stateDir, `claude-reset-credits-${sha256(configDir).slice(0, 16)}.json`);

export const forgetClaudeResetCredits = Effect.fn("claudeResetCredits.forget")(function* (
  cacheFile: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(cacheFile, { force: true }).pipe(Effect.ignore);
});

// The cache is on disk because a restart refetches, and a dev server restarting on each edit gets
// the account rate limited.
export const readClaudeAccountUsage = Effect.fn("readClaudeAccountUsage")(
  function* (configDir: string, version: string, cacheFile?: string) {
    const token = yield* readAccessToken(configDir);
    if (!token) return undefined;
    const fs = yield* FileSystem.FileSystem;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const key = sha256(`${token}\n${version}`);
    const cached = cacheFile
      ? yield* fs.readFileString(cacheFile).pipe(Effect.flatMap(decodeCachedUsage), Effect.option)
      : Option.none();
    if (
      Option.isSome(cached) &&
      cached.value.key === key &&
      now >= cached.value.at &&
      now - cached.value.at < GRANTS_CACHE_TTL_MS
    ) {
      return accountUsageFromResponse(cached.value.body, now);
    }
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.get(`${API_BASE}/api/oauth/usage`, {
        urlParams: { cedar_ember: "1", skip_spend: "1" },
      }).pipe(withClaudeHeaders(token, version)),
    );
    const body = yield* HttpClientResponse.schemaBodyJson(UsageResponse)(
      yield* HttpClientResponse.filterStatusOk(response),
    );
    if (cacheFile) {
      const { cedar_ember, limits, weekly_scoped_shares } = body;
      yield* encodeCachedUsage({
        at: now,
        key,
        body: { cedar_ember, limits, weekly_scoped_shares },
      }).pipe(
        Effect.flatMap((json) => fs.writeFileString(cacheFile, json)),
        Effect.ignore,
      );
    }
    return accountUsageFromResponse(body, now);
  },
  Effect.timeout("10 seconds"),
  Effect.orElseSucceed(() => undefined),
);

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
