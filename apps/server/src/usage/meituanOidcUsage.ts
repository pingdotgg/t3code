import type { HttpQuotaAccount } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import {
  MEITUAN_OIDC_AUDIENCE_CATPAW,
  MEITUAN_OIDC_AUDIENCE_FRIDAY,
  type MeituanOidcServiceShape,
} from "../meituan/MeituanOidcService.ts";

const DEFAULT_CATPAW_CONSOLE_BASE_URL = "https://console.catpaw.sankuai.com";
const DEFAULT_FRIDAY_BASE_URL = "https://friday.sankuai.com";
const FRIDAY_TENANT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// Keyed per OIDC service instance so production caches across refreshes while isolated tests
// never share tenant state.
const fridayTenantCache = new WeakMap<
  MeituanOidcServiceShape,
  Map<string, { readonly tenantId: string; readonly expiresAtMs: number }>
>();

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const NANO_SCALE = 1_000_000_000n;

const NumericValue = Schema.Union([Schema.Finite, Schema.String]);

const CatpawQuotaResponse = Schema.Struct({
  code: Schema.optional(Schema.Number),
  status: Schema.optional(Schema.Number),
  data: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        configured: Schema.optional(Schema.Boolean),
        allocatedQuota: Schema.optional(NumericValue),
        usedAmount: Schema.optional(NumericValue),
      }),
    ),
  ),
});
const decodeCatpawQuota = Schema.decodeUnknownEffect(Schema.fromJsonString(CatpawQuotaResponse));

const FridayPersonalInfoResponse = Schema.Struct({
  code: Schema.optional(Schema.Number),
  status: Schema.optional(Schema.Number),
  data: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        tenantId: Schema.optional(Schema.String),
      }),
    ),
  ),
});
const decodeFridayPersonalInfo = Schema.decodeUnknownEffect(
  Schema.fromJsonString(FridayPersonalInfoResponse),
);

const FridayUsageResponse = Schema.Struct({
  code: Schema.optional(Schema.Number),
  status: Schema.optional(Schema.Number),
  data: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          productType: Schema.Number,
          initialQuota: Schema.optional(NumericValue),
          usedQuota: Schema.optional(NumericValue),
        }),
      ),
    ),
  ),
});
const decodeFridayUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(FridayUsageResponse));

function shanghaiNextDayIso(nowMs: number): string {
  const dayIndex = Math.floor((nowMs + SHANGHAI_OFFSET_MS) / DAY_MS);
  return DateTime.formatIso(DateTime.makeUnsafe((dayIndex + 1) * DAY_MS - SHANGHAI_OFFSET_MS));
}

function parseDecimalToNano(raw: string | number | undefined): bigint | null {
  if (raw === undefined) return null;
  const text = typeof raw === "number" ? (Number.isFinite(raw) ? raw.toString() : "") : raw.trim();
  if (text.length === 0) return null;
  const normalized = /[eE]/.test(text)
    ? Number.isFinite(Number(text))
      ? Number(text).toFixed(9)
      : ""
    : text;
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(normalized);
  if (!match) return null;
  const sign = match[1] === "-" ? -1n : 1n;
  const whole = BigInt(match[2]!);
  const fracRaw = match[3] ?? "";
  const frac = BigInt(fracRaw.slice(0, 9).padEnd(9, "0"));
  return sign * (whole * NANO_SCALE + frac);
}

function computeUsedPercent(usedNano: bigint, limitNano: bigint): number {
  if (limitNano <= 0n || usedNano <= 0n) return 0;
  const scaledHundredths = (usedNano * 10_000n + limitNano / 2n) / limitNano;
  const clamped = scaledHundredths > 10_000n ? 10_000n : scaledHundredths;
  return Number(clamped) / 100;
}

function needsAuthAccount(id: string, label: string): HttpQuotaAccount {
  return {
    id,
    label,
    status: "needs_auth",
    error: {
      code: "auth_required",
      message: "Sign in to Meituan OIDC to read quotas.",
    },
    windows: [],
  };
}

function unavailableAccount(
  id: string,
  label: string,
  code: string,
  message: string,
): HttpQuotaAccount {
  return {
    id,
    label,
    status: "unavailable",
    error: { code, message },
    windows: [],
  };
}

function isAuthStatusOrCode(status: number, code?: number, envelopeStatus?: number): boolean {
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) return true;
  if (envelopeStatus === 401 || envelopeStatus === 403) return true;
  return code === 401 || code === 403 || code === 30009;
}

const fetchAuthorizedJson = Effect.fn("meituanOidcUsage.fetchAuthorizedJson")(function* (input: {
  readonly http: HttpClient.HttpClient;
  readonly oidc: MeituanOidcServiceShape;
  readonly audience: string;
  readonly appName: string;
  readonly baseUrl: string;
  readonly url: string;
}) {
  const executeDirect = (token: string) =>
    input.http
      .execute(
        HttpClientRequest.get(input.url).pipe(
          HttpClientRequest.setHeader("Accept", "application/json"),
          HttpClientRequest.setHeader("access-token", token),
          HttpClientRequest.setHeader("x-requested-with", "XMLHttpRequest"),
        ),
      )
      .pipe(
        Effect.flatMap((response) =>
          response.text.pipe(
            Effect.map((text) => ({
              status: response.status,
              body: text.length > MAX_RESPONSE_BYTES ? text.slice(0, MAX_RESPONSE_BYTES) : text,
            })),
          ),
        ),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout("8 seconds"),
        Effect.result,
      );

  const token = yield* input.oidc.tokenExchange(input.audience);
  if (token) {
    const first = yield* executeDirect(token);
    if (first._tag === "Failure") {
      return { _tag: "networkError" as const };
    }
    if (first.success.status === 401 || first.success.status === 403) {
      yield* input.oidc.invalidateAudience(input.audience);
      const retriedToken = yield* input.oidc.tokenExchange(input.audience, { forceRefresh: true });
      if (retriedToken) {
        const second = yield* executeDirect(retriedToken);
        if (second._tag === "Failure") return { _tag: "networkError" as const };
        return { _tag: "ok" as const, status: second.success.status, body: second.success.body };
      }
      return { _tag: "needsAuth" as const };
    }
    return { _tag: "ok" as const, status: first.success.status, body: first.success.body };
  }

  const viaMtcurl = yield* input.oidc.fetchWithMtcurl({
    url: input.url,
    clientId: input.audience,
    appName: input.appName,
    baseUrl: input.baseUrl,
    authHeaderName: "access-token",
    headers: { "x-requested-with": "XMLHttpRequest" },
  });
  if (viaMtcurl) {
    return { _tag: "ok" as const, status: viaMtcurl.status, body: viaMtcurl.body };
  }
  return { _tag: "needsAuth" as const };
});

const readCatpawOidcAccount = Effect.fn("meituanOidcUsage.readCatpaw")(function* (input: {
  readonly http: HttpClient.HttpClient;
  readonly oidc: MeituanOidcServiceShape;
  readonly baseUrl?: string;
}) {
  const id = "catpaw-personal";
  const label = "CatPaw Console";
  const baseUrl = (input.baseUrl ?? DEFAULT_CATPAW_CONSOLE_BASE_URL).replace(/\/+$/u, "");
  const response = yield* fetchAuthorizedJson({
    http: input.http,
    oidc: input.oidc,
    audience: MEITUAN_OIDC_AUDIENCE_CATPAW,
    appName: "catpaw-console",
    baseUrl,
    url: `${baseUrl}/api/console/credit-hub/personal/quota`,
  });
  if (response._tag === "needsAuth") return needsAuthAccount(id, label);
  if (response._tag === "networkError") {
    return unavailableAccount(id, label, "upstream_error", "Could not read CatPaw quota.");
  }
  const decoded = yield* decodeCatpawQuota(response.body).pipe(Effect.orElseSucceed(() => null));
  if (isAuthStatusOrCode(response.status, decoded?.code, decoded?.status)) {
    return needsAuthAccount(id, label);
  }
  if (response.status !== 200 || !decoded || (decoded.code !== undefined && decoded.code !== 0)) {
    return unavailableAccount(
      id,
      label,
      "invalid_response",
      "CatPaw returned unreadable quota data.",
    );
  }
  if (!decoded.data?.configured) {
    return unavailableAccount(
      id,
      label,
      "quota_unavailable",
      "This account has no usable CatPaw quota.",
    );
  }
  const limitNano = parseDecimalToNano(decoded.data.allocatedQuota);
  const usedNano = parseDecimalToNano(decoded.data.usedAmount);
  if (limitNano === null || limitNano <= 0n || usedNano === null || usedNano < 0n) {
    return unavailableAccount(
      id,
      label,
      "invalid_response",
      "CatPaw returned unreadable quota data.",
    );
  }
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  return {
    id,
    label,
    status: "ok",
    windows: [
      {
        id: "catpaw_daily",
        kind: "other",
        label: "Daily",
        labels: { en: "Daily", "zh-CN": "日额度" },
        usedPercent: computeUsedPercent(usedNano, limitNano),
        resetsAt: shanghaiNextDayIso(nowMs),
      },
    ],
  } satisfies HttpQuotaAccount;
});

const readFridayOidcAccount = Effect.fn("meituanOidcUsage.readFriday")(function* (input: {
  readonly http: HttpClient.HttpClient;
  readonly oidc: MeituanOidcServiceShape;
  readonly baseUrl?: string;
}) {
  const id = "friday-personal";
  const label = "FRIDAY";
  const baseUrl = (input.baseUrl ?? DEFAULT_FRIDAY_BASE_URL).replace(/\/+$/u, "");
  let tenantByBaseUrl = fridayTenantCache.get(input.oidc);
  if (!tenantByBaseUrl) {
    tenantByBaseUrl = new Map();
    fridayTenantCache.set(input.oidc, tenantByBaseUrl);
  }

  // Untraced: runs inside meituanOidcUsage.readFriday's span.
  const resolveTenantId = Effect.fnUntraced(function* (bypassCache: boolean) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (!bypassCache) {
      const cached = tenantByBaseUrl.get(baseUrl);
      if (cached && nowMs < cached.expiresAtMs) {
        return { _tag: "ok" as const, tenantId: cached.tenantId, fromCache: true };
      }
    }
    const tenantRes = yield* fetchAuthorizedJson({
      http: input.http,
      oidc: input.oidc,
      audience: MEITUAN_OIDC_AUDIENCE_FRIDAY,
      appName: "friday",
      baseUrl,
      url: `${baseUrl}/cockpit/personalTenant/personalInfo`,
    });
    if (tenantRes._tag === "needsAuth") {
      tenantByBaseUrl.delete(baseUrl);
      return { _tag: "account" as const, account: needsAuthAccount(id, label) };
    }
    if (tenantRes._tag === "networkError") {
      return {
        _tag: "account" as const,
        account: unavailableAccount(
          id,
          label,
          "upstream_error",
          "Could not read FRIDAY tenant info.",
        ),
      };
    }
    const tenant = yield* decodeFridayPersonalInfo(tenantRes.body).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (isAuthStatusOrCode(tenantRes.status, tenant?.code, tenant?.status)) {
      tenantByBaseUrl.delete(baseUrl);
      return { _tag: "account" as const, account: needsAuthAccount(id, label) };
    }
    const tenantId = tenant?.data?.tenantId?.trim() ?? "";
    if (
      tenantRes.status !== 200 ||
      !tenant ||
      (tenant.code !== undefined && tenant.code !== 0 && tenant.code !== 200) ||
      !tenantId
    ) {
      tenantByBaseUrl.delete(baseUrl);
      return {
        _tag: "account" as const,
        account: unavailableAccount(
          id,
          label,
          "invalid_response",
          "FRIDAY returned unreadable tenant data.",
        ),
      };
    }
    tenantByBaseUrl.set(baseUrl, {
      tenantId,
      expiresAtMs: nowMs + FRIDAY_TENANT_CACHE_TTL_MS,
    });
    return { _tag: "ok" as const, tenantId, fromCache: false };
  });

  const readQuota = (tenantId: string) =>
    fetchAuthorizedJson({
      http: input.http,
      oidc: input.oidc,
      audience: MEITUAN_OIDC_AUDIENCE_FRIDAY,
      appName: "friday",
      baseUrl,
      url: `${baseUrl}/cockpit/usage/user/info?tenantId=${encodeURIComponent(tenantId)}`,
    });

  let resolved = yield* resolveTenantId(false);
  if (resolved._tag === "account") return resolved.account;

  let quotaRes = yield* readQuota(resolved.tenantId);
  if (quotaRes._tag === "needsAuth") {
    tenantByBaseUrl.delete(baseUrl);
    return needsAuthAccount(id, label);
  }
  if (quotaRes._tag === "networkError") {
    return unavailableAccount(id, label, "upstream_error", "Could not read FRIDAY quota.");
  }
  let quota = yield* decodeFridayUsage(quotaRes.body).pipe(Effect.orElseSucceed(() => null));
  if (isAuthStatusOrCode(quotaRes.status, quota?.code, quota?.status)) {
    tenantByBaseUrl.delete(baseUrl);
    return needsAuthAccount(id, label);
  }
  const quotaInvalid =
    quotaRes.status !== 200 ||
    !quota ||
    (quota.code !== undefined && quota.code !== 0 && quota.code !== 200) ||
    !quota.data;
  if (quotaInvalid && resolved.fromCache) {
    // Cached tenantId may have changed; refresh personalInfo once before reporting invalid data.
    tenantByBaseUrl.delete(baseUrl);
    resolved = yield* resolveTenantId(true);
    if (resolved._tag === "account") return resolved.account;
    quotaRes = yield* readQuota(resolved.tenantId);
    if (quotaRes._tag === "needsAuth") {
      tenantByBaseUrl.delete(baseUrl);
      return needsAuthAccount(id, label);
    }
    if (quotaRes._tag === "networkError") {
      return unavailableAccount(id, label, "upstream_error", "Could not read FRIDAY quota.");
    }
    quota = yield* decodeFridayUsage(quotaRes.body).pipe(Effect.orElseSucceed(() => null));
    if (isAuthStatusOrCode(quotaRes.status, quota?.code, quota?.status)) {
      tenantByBaseUrl.delete(baseUrl);
      return needsAuthAccount(id, label);
    }
  }
  if (
    quotaRes.status !== 200 ||
    !quota ||
    (quota.code !== undefined && quota.code !== 0 && quota.code !== 200) ||
    !quota.data
  ) {
    return unavailableAccount(
      id,
      label,
      "invalid_response",
      "FRIDAY returned unreadable quota data.",
    );
  }
  const product = quota.data.find((entry) => entry.productType === 99);
  if (!product) {
    return unavailableAccount(
      id,
      label,
      "quota_unavailable",
      "This account has no usable FRIDAY quota.",
    );
  }
  const limitNano = parseDecimalToNano(product.initialQuota);
  const usedNano = parseDecimalToNano(product.usedQuota);
  if (limitNano === null || limitNano <= 0n || usedNano === null || usedNano < 0n) {
    return unavailableAccount(
      id,
      label,
      "invalid_response",
      "FRIDAY returned unreadable quota data.",
    );
  }
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  return {
    id,
    label,
    status: "ok",
    windows: [
      {
        id: "friday_daily",
        kind: "other",
        label: "Daily",
        labels: { en: "Daily", "zh-CN": "日额度" },
        usedPercent: computeUsedPercent(usedNano, limitNano),
        resetsAt: shanghaiNextDayIso(nowMs),
      },
    ],
  } satisfies HttpQuotaAccount;
});

export const readMeituanOidcAccounts = Effect.fn("meituanOidcUsage.readAccounts")(
  function* (input: {
    readonly http: HttpClient.HttpClient;
    readonly oidc: MeituanOidcServiceShape;
    readonly catpawBaseUrl?: string;
    readonly fridayBaseUrl?: string;
  }) {
    return yield* Effect.all(
      [
        readCatpawOidcAccount({
          http: input.http,
          oidc: input.oidc,
          ...(input.catpawBaseUrl ? { baseUrl: input.catpawBaseUrl } : {}),
        }),
        readFridayOidcAccount({
          http: input.http,
          oidc: input.oidc,
          ...(input.fridayBaseUrl ? { baseUrl: input.fridayBaseUrl } : {}),
        }),
      ],
      { concurrency: "unbounded" },
    );
  },
);
