import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { CursorSettings } from "../settings.ts";
import { CURSOR_USAGE_WINDOWS } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Base64Url from "effect/encoding/Base64Url";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { DEFAULT_CURSOR_API_ENDPOINT, exchangeCursorApiKey } from "./apiKey.ts";

const CursorUsageResponse = Schema.Struct({
  billingCycleStart: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  billingCycleEnd: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  planUsage: Schema.optional(
    Schema.Struct({
      totalPercentUsed: Schema.optional(Schema.Number),
      autoPercentUsed: Schema.optional(Schema.Number),
      apiPercentUsed: Schema.optional(Schema.Number),
    }),
  ),
});

/** Cursor's dashboard percentages include bonus usage; spend / limit does not. */
export function cursorUsageResponseToLimits(
  response: typeof CursorUsageResponse.Type,
  checkedAt: string,
) {
  const reset = DateTime.make(Number(response.billingCycleEnd));
  const resetsAt =
    Number(response.billingCycleEnd) > 0 && Option.isSome(reset)
      ? DateTime.formatIso(reset.value)
      : undefined;
  const cycleStart = Number(response.billingCycleStart);
  const windowDurationMins =
    resetsAt && cycleStart > 0
      ? Math.round((Number(response.billingCycleEnd) - cycleStart) / 60_000)
      : 0;
  const windows: ServerProviderUsageWindow[] = [];
  if (response.planUsage) {
    for (const { id, label } of CURSOR_USAGE_WINDOWS) {
      const usedPercent = response.planUsage[id];
      if (usedPercent === undefined || !Number.isFinite(usedPercent)) continue;
      windows.push({
        id,
        kind: "monthly",
        label,
        usedPercent: clampPercent(usedPercent),
        ...(resetsAt ? { resetsAt } : {}),
        ...(windowDurationMins > 0 ? { windowDurationMins } : {}),
      });
    }
  }
  return windows.length > 0
    ? makeUsageLimits({ checkedAt, windows })
    : makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
}

// Each browser sign-in mints a distinct API key, so the key itself cannot
// identify the account across environments. The exchanged access token's
// JWT `sub` is the account, so hash it — as accountUsage does — to let
// environments reporting the same account merge in the Limits panel.
const decodeJwtClaims = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ sub: Schema.optionalKey(Schema.String) })),
);

const cursorCredentialFingerprint = Effect.fn("cursorCredentialFingerprint")(function* (
  token: string,
) {
  const payload = Base64Url.decodeString(token.split(".")[1] ?? "");
  if (Result.isFailure(payload)) return undefined;
  const claims = yield* decodeJwtClaims(payload.success).pipe(Effect.option);
  const sub = Option.isSome(claims) ? claims.value.sub : undefined;
  if (!sub?.trim()) return undefined;
  const digest = yield* Digest.Digest.pipe(Effect.provide(Digest.layerWebCrypto));
  return yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(`cursor\0${sub}`))
    .pipe(Effect.map(Hex.encode), Effect.orDie);
});

const withCredentialFingerprint = <T extends object>(
  limits: T,
  credentialFingerprint: string | undefined,
): T & { readonly credentialFingerprint?: string } =>
  credentialFingerprint === undefined ? limits : { ...limits, credentialFingerprint };

export const readCursorUsageLimits = Effect.fn("readCursorUsageLimits")(function* (
  settings: Pick<CursorSettings, "apiEndpoint">,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  // Set before the usage request, so a failed probe still carries the identity.
  let credentialFingerprint: string | undefined;
  return yield* Effect.gen(function* () {
    const endpoint = (
      settings.apiEndpoint?.trim() ||
      environment.CURSOR_API_ENDPOINT?.trim() ||
      DEFAULT_CURSOR_API_ENDPOINT
    ).replace(/\/$/, "");
    let token = environment.CURSOR_AUTH_TOKEN?.trim();
    const apiKey = environment.CURSOR_API_KEY?.trim();
    if (!token && apiKey) {
      if (endpoint !== DEFAULT_CURSOR_API_ENDPOINT) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: "Grok Build usage for an API key requires the default Cursor endpoint.",
        });
      }
      token = yield* exchangeCursorApiKey(apiKey);
    }
    if (!token) return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    credentialFingerprint = yield* cursorCredentialFingerprint(token);
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.post(`${endpoint}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`).pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeaders({
          "connect-protocol-version": "1",
          "x-cursor-client-type": "cli",
        }),
        HttpClientRequest.bodyJsonUnsafe({}),
      ),
    );
    const body = yield* HttpClientResponse.schemaBodyJson(CursorUsageResponse)(
      yield* HttpClientResponse.filterStatusOk(response),
    );
    return withCredentialFingerprint(
      cursorUsageResponseToLimits(body, checkedAt),
      credentialFingerprint,
    );
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() =>
      withCredentialFingerprint(
        makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: "Grok Build could not read usage limits.",
        }),
        credentialFingerprint,
      ),
    ),
  );
});
