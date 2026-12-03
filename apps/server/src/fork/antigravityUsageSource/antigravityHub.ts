import {
  ProviderDriverKind,
  UsageLimitSourceError,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
} from "@t3tools/contracts";
import { makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

import { usageReadAt, withAccountReadAt } from "../usageReadAt/usageReadAt.ts";

const ANTIGRAVITY_SUMMARY_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";

const SUMMARY_WINDOW_MINS = new Map([
  ["5h", 5 * 60],
  ["weekly", 7 * 24 * 60],
]);

const Quota = Schema.Struct({
  remainingFraction: Schema.optional(Schema.Number),
  resetTime: Schema.optional(Schema.String),
});
const Bucket = Schema.Struct({
  ...Quota.fields,
  bucketId: Schema.NonEmptyString,
  window: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
});
const Summary = Schema.Struct({
  groups: Schema.optional(
    Schema.Array(
      Schema.Struct({
        displayName: Schema.optional(Schema.String),
        buckets: Schema.optional(Schema.Array(Bucket)),
      }),
    ),
  ),
  buckets: Schema.optional(Schema.Array(Bucket)),
});

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSummary = Schema.decodeUnknownEffect(Summary);

// Matches cliproxyApi.ts's management URL resolver so allow-list checks align 1:1 with outbound requests.
function resolveHubApiCallUrl(raw: string): string | undefined {
  const url = URL.parse(raw.trim());
  if (!url || !/^https?:$/.test(url.protocol)) return undefined;
  url.pathname = url.pathname.replace(/(\/management\.html)?\/?$/i, "/");
  return new URL("v0/management/api-call", url).toString();
}

function allowListedApiCallUrls(raw: string | undefined): ReadonlySet<string> {
  if (!raw) return new Set();
  const urls = new Set<string>();
  for (const entry of raw.split(",")) {
    const resolved = resolveHubApiCallUrl(entry);
    if (resolved !== undefined) urls.add(resolved);
  }
  return urls;
}

/**
 * Returns true when at least one valid HTTP(S) Antigravity usage hub URL is allow-listed in
 * `T3CODE_HUB_ANTIGRAVITY_USAGE_URLS`.
 */
export function hasAntigravityUsageHub(environment: NodeJS.ProcessEnv): boolean {
  return allowListedApiCallUrls(environment.T3CODE_HUB_ANTIGRAVITY_USAGE_URLS).size > 0;
}

function iso(value: string | undefined): string | undefined {
  const parsed = value ? DateTime.make(value) : Option.none();
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function quotaWindow(
  id: string,
  label: string,
  quota: typeof Quota.Type,
  kind: ServerProviderUsageWindow["kind"] = "other",
  windowDurationMins?: number,
): ServerProviderUsageWindow | undefined {
  if (quota.remainingFraction === undefined || !Number.isFinite(quota.remainingFraction)) {
    return undefined;
  }
  const resetsAt = iso(quota.resetTime);
  return {
    id,
    label,
    kind,
    usedPercent: (1 - Math.max(0, Math.min(1, quota.remainingFraction))) * 100,
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
  };
}

function summaryResetTime(
  bucket: typeof Bucket.Type,
  windowDurationMins: number | undefined,
  referenceAt: number,
): string | undefined {
  // Untouched summary buckets report a rolling full-window reset relative to when the snapshot was fetched.
  const untouched =
    bucket.remainingFraction === 1 &&
    bucket.description === undefined &&
    windowDurationMins !== undefined &&
    Math.abs(Date.parse(bucket.resetTime ?? "") - referenceAt - windowDurationMins * 60_000) <=
      60_000;
  return untouched ? undefined : bucket.resetTime;
}

function summaryWindows(summary: typeof Summary.Type, referenceAt: number) {
  const windows = new Map<string, ServerProviderUsageWindow>();
  const groups = summary.groups?.some((group) => group.buckets?.length)
    ? summary.groups
    : [{ buckets: summary.buckets }];
  for (const group of groups ?? []) {
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled) continue;
      // Argon and Carbon are metered separately from the default Gemini buckets.
      const family = bucket.bucketId.startsWith("gemini-argon-")
        ? group.displayName?.trim() || "Gemini Argon"
        : bucket.bucketId.startsWith("gemini-carbon-")
          ? group.displayName?.trim() || "Gemini Carbon"
          : bucket.bucketId.startsWith("gemini-")
            ? "Gemini"
            : bucket.bucketId.startsWith("3p-")
              ? "Claude & GPT (shared)"
              : group.displayName?.trim() || bucket.bucketId;
      const weekly = bucket.window === "weekly";
      const session = bucket.window === "5h";
      const windowDurationMins = SUMMARY_WINDOW_MINS.get(bucket.window ?? "");
      const window = quotaWindow(
        bucket.bucketId,
        `${family} · ${weekly ? "Weekly" : session ? "5-hour" : bucket.displayName?.trim() || "Quota"}`,
        { ...bucket, resetTime: summaryResetTime(bucket, windowDurationMins, referenceAt) },
        weekly ? "weekly" : session ? "session" : "other",
        windowDurationMins,
      );
      if (window) windows.set(window.id, window);
    }
  }
  return [...windows.values()];
}

const antigravitySummaryWindows = (response: unknown, referenceAt: number) =>
  decodeSummary(response).pipe(Effect.map((summary) => summaryWindows(summary, referenceAt)));

type HubCall = (
  url: string,
  data?: unknown,
) => Effect.Effect<string, UsageLimitSourceError | Schema.SchemaError>;

type HubReading = Omit<UsageLimitSourceAccount, "id" | "driver">;
type HubIdentity = Pick<UsageLimitSourceAccount, "label" | "email" | "workspaceId">;

interface HubProviderLike<A> {
  readonly driver: ProviderDriverKind;
  readonly header: (account: A) => Record<string, string>;
  readonly read: (input: {
    readonly account: A;
    readonly call: HubCall;
    readonly checkedAt: string;
  }) => Effect.Effect<HubReading, UsageLimitSourceError | Schema.SchemaError>;
}

function antigravityHubProvider<A extends { readonly project_id?: unknown }>(
  listedIdentity: (account: A) => HubIdentity,
): HubProviderLike<A> {
  return {
    driver: ProviderDriverKind.make("antigravity"),
    header: () => ({
      Authorization: "Bearer $TOKEN$",
      "Content-Type": "application/json",
    }),
    read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
      const project = typeof account.project_id === "string" ? account.project_id.trim() : "";
      if (!project) {
        return yield* new UsageLimitSourceError({ detail: "No Antigravity project reported." });
      }
      const requestedAt = DateTime.toEpochMillis(yield* DateTime.now);
      const summary = yield* call(ANTIGRAVITY_SUMMARY_URL, { project }).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      );
      const readAt = usageReadAt(summary);
      const referenceAt = readAt !== undefined ? Date.parse(readAt) : requestedAt;
      const windows = yield* antigravitySummaryWindows(yield* decodeJson(summary), referenceAt);
      if (windows.length === 0) {
        return yield* new UsageLimitSourceError({ detail: "No Antigravity quota reported." });
      }
      return withAccountReadAt(summary, {
        ...listedIdentity(account),
        usageLimits: makeUsageLimits({ checkedAt, windows }),
      });
    }),
  };
}

/**
 * Enables Antigravity hub reading only for endpoints explicitly listed in
 * `T3CODE_HUB_ANTIGRAVITY_USAGE_URLS`, so unlisted pass-through hubs never forward requests to Google.
 */
export const hubProvidersWithAntigravity = Effect.fn("AntigravityHub.hubProvidersWithAntigravity")(
  function* <A extends { readonly project_id?: unknown }, P extends HubProviderLike<A>>(
    base: ReadonlyMap<string, P>,
    hubUrl: string,
    listedIdentity: (account: A) => HubIdentity,
  ): Effect.fn.Return<ReadonlyMap<string, HubProviderLike<A>>> {
    const target = resolveHubApiCallUrl(hubUrl);
    if (target === undefined) return base;
    const allowList = allowListedApiCallUrls(
      (yield* HostProcess.Environment).T3CODE_HUB_ANTIGRAVITY_USAGE_URLS,
    );
    if (!allowList.has(target)) return base;
    return new Map<string, HubProviderLike<A>>([
      ...base,
      ["antigravity", antigravityHubProvider(listedIdentity)],
    ]);
  },
);
