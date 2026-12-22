// oxlint-disable effecttsgo/node-builtin-import -- OIDC loopback callback server uses Node HTTP APIs.
import * as NodeHttp from "node:http";
import { isMeituanServiceEnabled } from "@t3tools/contracts";
import { readMis } from "@t3tools/source-control-meituan/shared/definition";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import * as ProcessRunner from "../processRunner.ts";
import * as Settings from "../serverSettings.ts";
import { extractMisFromToken } from "./meituanSsoRedaction.ts";
import { makeSkillInstallerNode } from "../skills/skillInstallerNode.ts";
import { findModernNpm } from "../sourceControl/meituanNpm.ts";

const MEITUAN_OIDC_ORIGIN = "https://ssosv.sankuai.com";
const MEITUAN_OIDC_ROOT_CLIENT_ID = "f29616e499";
export const MEITUAN_OIDC_AUDIENCE_CATPAW = "518aba86d4";
export const MEITUAN_OIDC_AUDIENCE_FRIDAY = "893260a2ae";
export const MEITUAN_OIDC_AUDIENCE_MCM = "c1e095b546";
export const MEITUAN_OIDC_LOGIN_URL = `${MEITUAN_OIDC_ORIGIN}/`;

const MEITUAN_OIDC_SDK_VERSION = "web-sdk-oidc-cli";
const MEITUAN_OIDC_CALLBACK_PORTS = [9152, 19152, 19153, 19154] as const;
const AUDIENCE_TOKEN_TTL_MS = 25 * 60_000;
const ROOT_REFRESH_FAILURE_COOLDOWN_MS = 5 * 60_000;
const ROOT_REFRESH_FAILURE_MAX_COOLDOWN_MS = 60 * 60_000;
const AUDIENCE_EXCHANGE_FAILURE_COOLDOWN_MS = 15 * 60_000;
const MTCURL_SDK_DIR_CACHE_TTL_MS = 5 * 60_000;
const MTCURL_BIN_CACHE_TTL_MS = 5 * 60_000;
const KEEPALIVE_INTERVAL = "6 hours" as const;
const MAX_OIDC_RESPONSE_BYTES = 256 * 1024;
const TOKEN_EXCHANGE_RETRY_CODES = new Set([401, 80002]);

export class MeituanOidcError extends Schema.TaggedError<
  MeituanOidcError,
  { readonly brand: unique symbol }
>()("MeituanOidcError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface MeituanOidcLoginSession {
  readonly authorizeUrl: string;
  readonly waitForCompletion: Effect.Effect<boolean>;
}

export interface MeituanOidcMtcurlFetchInput {
  readonly url: string;
  readonly clientId: string;
  readonly appName: string;
  readonly baseUrl: string;
  readonly authHeaderName?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface MeituanOidcMtcurlFetchResult {
  readonly status: number;
  readonly body: string;
}

const StoredOidcSessionSchema = Schema.Struct({
  access_token: Schema.optional(Schema.NullOr(Schema.String)),
  refresh_token: Schema.optional(Schema.NullOr(Schema.String)),
  id_token: Schema.optional(Schema.NullOr(Schema.String)),
  token_exchange_attestation: Schema.optional(Schema.NullOr(Schema.String)),
  modified_at: Schema.optional(Schema.NullOr(Schema.Number)),
});
type StoredOidcSession = typeof StoredOidcSessionSchema.Type;
const StoredOidcSessionJson = Schema.fromJsonString(StoredOidcSessionSchema);
const decodeStoredSession = Schema.decodeUnknownEffect(StoredOidcSessionJson);
const encodeStoredSession = Schema.encodeEffect(StoredOidcSessionJson);
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const OidcApiEnvelope = Schema.Struct({
  code: Schema.optional(Schema.Number),
  msg: Schema.optional(Schema.NullOr(Schema.String)),
  message: Schema.optional(Schema.NullOr(Schema.String)),
  data: Schema.optional(Schema.Unknown),
});
const decodeOidcEnvelope = Schema.decodeUnknownEffect(Schema.fromJsonString(OidcApiEnvelope));

const MtcurlEnvelope = Schema.Struct({
  status_code: Schema.Number,
  body: Schema.optional(Schema.Unknown),
});
const decodeMtcurlEnvelope = Schema.decodeUnknownEffect(Schema.fromJsonString(MtcurlEnvelope));

function isSuccessCode(code: number | undefined): boolean {
  return code === 0 || code === 200;
}

function rootRefreshFailureCooldownMs(failures: number): number {
  return Math.min(
    ROOT_REFRESH_FAILURE_COOLDOWN_MS * 2 ** Math.max(0, failures - 1),
    ROOT_REFRESH_FAILURE_MAX_COOLDOWN_MS,
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readStringField(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function extractExchangedToken(data: unknown, audience: string): string | null {
  const record = asRecord(data);
  if (!record) return null;
  const direct = readStringField(record, "access_token") ?? readStringField(record, "accessToken");
  if (direct) return direct;
  const nested = asRecord(record[audience]);
  return readStringField(nested, "access_token") ?? readStringField(nested, "accessToken");
}

function fixedOidcParams(): URLSearchParams {
  return new URLSearchParams({
    loginProtocol: "OIDC",
    sdk: MEITUAN_OIDC_SDK_VERSION,
    mode: "cli",
  });
}

function renderCallbackHtml(ok: boolean, message: string): string {
  const title = ok ? "Meituan OIDC Sign-in Complete" : "Meituan OIDC Sign-in Failed";
  const escaped = message.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title></head>
<body style="font-family:system-ui,-apple-system,sans-serif;padding:2rem;line-height:1.5">
<h1>${title}</h1>
<p>${escaped}</p>
</body>
</html>`;
}

export interface MeituanOidcSessionSnapshot {
  readonly authenticated: boolean;
  readonly modifiedAt: number | null;
  readonly mis: string | null;
}

export interface MeituanOidcServiceShape {
  readonly readStatus: Effect.Effect<MeituanOidcSessionSnapshot>;
  readonly refreshRootSession: Effect.Effect<boolean>;
  readonly tokenExchange: (
    audience: string,
    options?: { readonly forceRefresh?: boolean },
  ) => Effect.Effect<string | null>;
  readonly invalidateAudience: (audience: string) => Effect.Effect<void>;
  readonly syncMcmToken: Effect.Effect<boolean>;
  readonly startLoginSession: Effect.Effect<MeituanOidcLoginSession, MeituanOidcError, Scope.Scope>;
  readonly fetchWithMtcurl: (
    input: MeituanOidcMtcurlFetchInput,
  ) => Effect.Effect<MeituanOidcMtcurlFetchResult | null>;
  readonly startKeepalive: Effect.Effect<void>;
}

export class MeituanOidcService extends Context.Reference<MeituanOidcServiceShape>(
  "t3/meituan/MeituanOidcService",
  {
    defaultValue: () => ({
      readStatus: Effect.succeed({ authenticated: false, modifiedAt: null, mis: null }),
      refreshRootSession: Effect.succeed(false),
      tokenExchange: () => Effect.succeed(null),
      invalidateAudience: () => Effect.void,
      syncMcmToken: Effect.succeed(false),
      startLoginSession: Effect.fail(
        new MeituanOidcError({
          detail: "Meituan OIDC service is not configured on this environment.",
        }),
      ),
      fetchWithMtcurl: () => Effect.succeed(null),
      startKeepalive: Effect.void,
    }),
  },
) {}

export interface MakeMeituanOidcOptions {
  readonly origin?: string;
  readonly clientId?: string;
  readonly storagePath?: string;
  readonly callbackPorts?: ReadonlyArray<number>;
}

export const makeMeituanOidcService = Effect.fn("MeituanOidcService.make")(function* (
  options: MakeMeituanOidcOptions = {},
) {
  const http = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const hostEnv = yield* HostProcess.Environment;
  const cwd = yield* HostProcess.WorkingDirectory;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const runner = yield* ProcessRunner.ProcessRunner;
  const settingsService = yield* Settings.ServerSettingsService;
  const resolveCliNode = yield* makeSkillInstallerNode;
  const scope = yield* Scope.Scope;

  const origin = (options.origin ?? MEITUAN_OIDC_ORIGIN).replace(/\/+$/u, "");
  const clientId = options.clientId ?? MEITUAN_OIDC_ROOT_CLIENT_ID;
  const storagePath =
    options.storagePath ?? path.join(home, ".sso-web-oidc-cli-storage", `product_${clientId}.json`);
  const callbackPorts = options.callbackPorts ?? MEITUAN_OIDC_CALLBACK_PORTS;

  const rootLock = yield* Semaphore.make(1);
  const mtcurlSdkDirLock = yield* Semaphore.make(1);
  const mtcurlBinLock = yield* Semaphore.make(1);
  const audienceCache = new Map<string, { readonly token: string; readonly expiresAtMs: number }>();
  // A failed audience exchange is cached briefly so refresh cycles that fall back to mtcurl do not
  // pay for a doomed token-exchange round trip on every poll.
  const failedAudienceExchanges = new Map<string, number>();
  let failedRootRefresh: {
    readonly fingerprint: string;
    readonly failedAtMs: number;
    readonly failures: number;
  } | null = null;
  let cachedMtcurlSdkDir: { readonly dir: string | null; readonly checkedAtMs: number } | null =
    null;
  let cachedMtcurlBin: { readonly path: string | null; readonly checkedAtMs: number } | null = null;

  const rootCredentialFingerprint = (
    accessToken: string,
    refreshToken: string,
    attestation: string,
  ) =>
    digest
      .digest(
        Digest.sha256,
        new TextEncoder().encode(`${accessToken}\0${refreshToken}\0${attestation}`),
      )
      .pipe(Effect.map(Hex.encode), Effect.orDie);

  const oidcSdkPackagePath = (dir: string) =>
    path.join(dir, "node_modules", "@mtfe", "sso-web-oidc-cli", "package.json");

  const readStored = Effect.fn("MeituanOidcService.readStored")(function* () {
    const content = yield* fs.readFileString(storagePath).pipe(Effect.orElseSucceed(() => ""));
    if (content.trim().length === 0) return null;
    return yield* decodeStoredSession(content).pipe(
      Effect.orElseSucceed((): StoredOidcSession | null => null),
    );
  });

  const saveStored = Effect.fn("MeituanOidcService.saveStored")(function* (
    next: StoredOidcSession,
  ) {
    const dir = path.dirname(storagePath);
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    const suffix = Hex.encode(yield* random.randomBytes(6));
    const tempPath = `${storagePath}.${suffix}.tmp`;
    const payload = `${yield* encodeStoredSession(next)}\n`;
    yield* fs.writeFileString(tempPath, payload, { mode: 0o600 }).pipe(
      Effect.tap(() => fs.chmod(tempPath, 0o600).pipe(Effect.ignore)),
      Effect.andThen(fs.rename(tempPath, storagePath)),
      Effect.onError(() => fs.remove(tempPath).pipe(Effect.ignore)),
    );
    failedRootRefresh = null;
    // New root credentials may make previously rejected audiences exchange successfully.
    failedAudienceExchanges.clear();
  });

  const readBoundedBody = (response: HttpClientResponse.HttpClientResponse) =>
    response.text.pipe(
      Effect.map((text) =>
        text.length > MAX_OIDC_RESPONSE_BYTES ? text.slice(0, MAX_OIDC_RESPONSE_BYTES) : text,
      ),
    );

  const requestOidcJson = Effect.fn("MeituanOidcService.requestOidcJson")(function* (
    request: HttpClientRequest.HttpClientRequest,
  ) {
    const requestPathname = (() => {
      try {
        return new URL(request.url).pathname;
      } catch {
        return "unknown";
      }
    })();
    const outcome = yield* http.execute(request).pipe(
      Effect.flatMap((response) =>
        Effect.gen(function* () {
          const text = yield* readBoundedBody(response);
          const parsed = yield* decodeOidcEnvelope(text).pipe(Effect.orElseSucceed(() => null));
          return { status: response.status, envelope: parsed };
        }),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      // OIDC 401/403 responses are handled explicitly; inner HTTP client spans mark 4xx as errors.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout("10 seconds"),
      Effect.result,
    );
    if (outcome._tag === "Success") {
      if (outcome.success.status >= 500) {
        yield* Effect.logWarning("Meituan OIDC request returned server error", {
          path: requestPathname,
          status: outcome.success.status,
        });
      }
      return outcome.success;
    }
    if (
      HttpClientError.isHttpClientError(outcome.failure) &&
      outcome.failure.reason._tag === "StatusCodeError"
    ) {
      const status = outcome.failure.reason.response.status;
      if (status >= 500) {
        yield* Effect.logWarning("Meituan OIDC request returned server error", {
          path: requestPathname,
          status,
        });
      }
      return { status, envelope: null };
    }
    yield* Effect.logWarning("Meituan OIDC request failed", {
      path: requestPathname,
      reason: HttpClientError.isHttpClientError(outcome.failure)
        ? outcome.failure.reason._tag
        : outcome.failure._tag,
    });
    return null;
  });

  const refreshRootSessionUnlocked = Effect.fn("MeituanOidcService.refreshRootSessionUnlocked")(
    function* (staleAccessToken?: string) {
      const current = yield* readStored();
      const accessToken = current?.access_token?.trim() || "";
      const refreshToken = current?.refresh_token?.trim() || "";
      const attestation = current?.token_exchange_attestation?.trim() || "";
      if (!accessToken && !refreshToken) {
        failedRootRefresh = null;
        return false;
      }
      // Another concurrent caller already rotated the root session while we waited on rootLock.
      if (staleAccessToken && accessToken && accessToken !== staleAccessToken) {
        return true;
      }

      const fingerprint = yield* rootCredentialFingerprint(accessToken, refreshToken, attestation);
      const checkNowMs = yield* Clock.currentTimeMillis;
      let priorFailures = 0;
      if (failedRootRefresh !== null) {
        if (failedRootRefresh.fingerprint !== fingerprint) {
          failedRootRefresh = null;
        } else {
          const cooldownMs = rootRefreshFailureCooldownMs(failedRootRefresh.failures);
          if (
            checkNowMs >= failedRootRefresh.failedAtMs &&
            checkNowMs - failedRootRefresh.failedAtMs < cooldownMs
          ) {
            return false;
          }
          priorFailures = failedRootRefresh.failures;
          failedRootRefresh = null;
        }
      }

      const params = fixedOidcParams();
      params.set("client_id", clientId);
      let request = HttpClientRequest.post(`${origin}/websso/token/get?${params.toString()}`).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
        HttpClientRequest.setHeader("Content-Type", "application/json"),
      );
      if (accessToken) {
        request = HttpClientRequest.setHeader(request, "Authorization", `Bearer ${accessToken}`);
      }
      if (refreshToken) {
        request = HttpClientRequest.setHeader(
          request,
          "Authorization-Refresh",
          `Bearer ${refreshToken}`,
        );
      }
      if (attestation) {
        request = HttpClientRequest.setHeader(
          request,
          "Authorization-Attestation",
          `Bearer ${attestation}`,
        );
      }

      const res = yield* requestOidcJson(request);
      if (
        res !== null &&
        (res.status === 401 ||
          res.status === 403 ||
          (res.envelope?.code !== undefined && TOKEN_EXCHANGE_RETRY_CODES.has(res.envelope.code)))
      ) {
        failedRootRefresh = {
          fingerprint,
          failedAtMs: yield* Clock.currentTimeMillis,
          failures: priorFailures + 1,
        };
        return false;
      }
      if (!res || res.status !== 200 || !res.envelope || !isSuccessCode(res.envelope.code)) {
        return false;
      }
      const data = asRecord(res.envelope.data);
      const nextAccess = readStringField(data, "access_token") ?? accessToken;
      const nextRefresh = readStringField(data, "refresh_token") ?? refreshToken;
      const nextAttestation = readStringField(data, "token_exchange_attestation") ?? attestation;
      if (!nextAccess) return false;

      const nowMs = yield* Clock.currentTimeMillis;
      const merged: StoredOidcSession = {
        access_token: nextAccess,
        refresh_token: nextRefresh || null,
        id_token: readStringField(data, "id_token") ?? current?.id_token ?? null,
        token_exchange_attestation: nextAttestation || null,
        modified_at: nowMs,
      };
      const changed =
        merged.access_token !== current?.access_token ||
        merged.refresh_token !== current?.refresh_token ||
        merged.token_exchange_attestation !== current?.token_exchange_attestation;
      if (changed) {
        yield* saveStored(merged).pipe(Effect.ignoreCause({ log: true }));
        audienceCache.clear();
      }
      failedAudienceExchanges.clear();
      failedRootRefresh = null;
      return true;
    },
  );

  const refreshRootSessionWithStaleCheck = (staleAccessToken?: string) =>
    refreshRootSessionUnlocked(staleAccessToken).pipe(rootLock.withPermits(1));
  const refreshRootSession = refreshRootSessionWithStaleCheck();

  const exchangeOnce = Effect.fn("MeituanOidcService.exchangeOnce")(function* (
    audience: string,
    session: StoredOidcSession,
  ) {
    const accessToken = session.access_token?.trim() || "";
    const attestation = session.token_exchange_attestation?.trim() || "";
    if (!accessToken || !attestation) {
      return { _tag: "needsRefresh" as const };
    }
    const params = fixedOidcParams();
    const request = HttpClientRequest.post(
      `${origin}/websso/auth/token-exchange?${params.toString()}`,
    ).pipe(
      HttpClientRequest.setHeader("Accept", "application/json"),
      HttpClientRequest.setHeader("Content-Type", "application/json"),
      HttpClientRequest.bodyJsonUnsafe({
        client_id: clientId,
        audience: [audience],
        access_token: accessToken,
        token_exchange_attestation: attestation,
      }),
    );
    const res = yield* requestOidcJson(request);
    if (!res) return { _tag: "failed" as const };
    if (
      res.status === 401 ||
      (res.envelope?.code !== undefined && TOKEN_EXCHANGE_RETRY_CODES.has(res.envelope.code))
    ) {
      return { _tag: "needsRefresh" as const };
    }
    if (res.status !== 200 || !res.envelope || !isSuccessCode(res.envelope.code)) {
      return { _tag: "failed" as const };
    }
    const token = extractExchangedToken(res.envelope.data, audience);
    return token ? { _tag: "ok" as const, token } : { _tag: "failed" as const };
  });

  const tokenExchange = Effect.fn("MeituanOidcService.tokenExchange")(function* (
    audience: string,
    opts?: { readonly forceRefresh?: boolean },
  ) {
    const target = audience.trim();
    if (!target) return null;
    const nowMs = yield* Clock.currentTimeMillis;
    if (opts?.forceRefresh) {
      failedAudienceExchanges.delete(target);
    } else {
      const cached = audienceCache.get(target);
      if (cached && nowMs < cached.expiresAtMs) {
        yield* Effect.annotateCurrentSpan("meituan.oidc.exchange_outcome", "cache_hit");
        return cached.token;
      }
      const retryAtMs = failedAudienceExchanges.get(target);
      if (retryAtMs !== undefined) {
        if (nowMs < retryAtMs) {
          yield* Effect.annotateCurrentSpan("meituan.oidc.exchange_outcome", "cooldown");
          return null;
        }
        failedAudienceExchanges.delete(target);
      }
    }

    const recordFailure = (reason: string) =>
      Effect.annotateCurrentSpan("meituan.oidc.exchange_outcome", reason).pipe(
        Effect.andThen(Clock.currentTimeMillis),
        Effect.map((failedAtMs) => {
          failedAudienceExchanges.set(target, failedAtMs + AUDIENCE_EXCHANGE_FAILURE_COOLDOWN_MS);
          return null;
        }),
      );

    const initialSession = yield* readStored();
    if (!initialSession) {
      yield* Effect.annotateCurrentSpan("meituan.oidc.exchange_outcome", "no_session");
      return null;
    }

    let exchanged = yield* exchangeOnce(target, initialSession);
    if (exchanged._tag === "needsRefresh") {
      const refreshed = yield* refreshRootSessionWithStaleCheck(
        initialSession.access_token?.trim() || undefined,
      );
      if (!refreshed) return yield* recordFailure("refresh_failed");
      const freshSession = yield* readStored();
      if (!freshSession) return yield* recordFailure("no_session_after_refresh");
      exchanged = yield* exchangeOnce(target, freshSession);
    }
    if (exchanged._tag !== "ok") return yield* recordFailure("exchange_failed");

    const updatedNowMs = yield* Clock.currentTimeMillis;
    failedAudienceExchanges.delete(target);
    audienceCache.set(target, {
      token: exchanged.token,
      expiresAtMs: updatedNowMs + AUDIENCE_TOKEN_TTL_MS,
    });
    yield* Effect.annotateCurrentSpan("meituan.oidc.exchange_outcome", "ok");
    return exchanged.token;
  });

  const invalidateAudience = (audience: string) =>
    Effect.sync(() => {
      const target = audience.trim();
      audienceCache.delete(target);
      failedAudienceExchanges.delete(target);
    });

  const exchangeCodeForRootTokens = Effect.fn("MeituanOidcService.exchangeCodeForRootTokens")(
    function* (code: string, state: string, codeVerifier: string) {
      const params = fixedOidcParams();
      params.set("code", code);
      params.set("code_verifier", codeVerifier);
      params.set("state", state);
      params.set("client_id", clientId);
      params.set("original-url", "/");
      const request = HttpClientRequest.get(
        `${origin}/websso/oauth/pkce?${params.toString()}`,
      ).pipe(HttpClientRequest.setHeader("Accept", "application/json"));
      const res = yield* requestOidcJson(request);
      if (!res || res.status !== 200 || !res.envelope || !isSuccessCode(res.envelope.code)) {
        return false;
      }
      const data = asRecord(res.envelope.data);
      const accessToken = readStringField(data, "access_token");
      if (!accessToken) return false;
      const nowMs = yield* Clock.currentTimeMillis;
      yield* saveStored({
        access_token: accessToken,
        refresh_token: readStringField(data, "refresh_token"),
        id_token: readStringField(data, "id_token"),
        token_exchange_attestation: readStringField(data, "token_exchange_attestation"),
        modified_at: nowMs,
      }).pipe(rootLock.withPermits(1));
      audienceCache.clear();
      failedAudienceExchanges.clear();
      return true;
    },
  );

  const startLoginSessionFn = Effect.fn("MeituanOidcService.startLoginSession")(function* () {
    const codeVerifier = Base64Url.encode(yield* random.randomBytes(48));
    const codeChallenge = Base64Url.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(codeVerifier)),
    );
    const state = Hex.encode(yield* random.randomBytes(16));
    const completed = yield* Deferred.make<boolean>();
    const services = yield* Effect.context<never>();
    const runWithServices = Effect.runPromiseWith(services);

    const listenOnPort = (port: number) =>
      Effect.callback<{ readonly server: NodeHttp.Server; readonly port: number }, Error>(
        (resume) => {
          const server = NodeHttp.createServer((req, res) => {
            const rawUrl = req.url ?? "/";
            const parsed = URL.parse(rawUrl, `http://localhost:${port}`);
            if (!parsed || parsed.pathname !== "/websso/oauth/callback") {
              res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
              res.end("Not Found");
              return;
            }
            const code = parsed.searchParams.get("code")?.trim() ?? "";
            const returnedState = parsed.searchParams.get("state")?.trim() ?? "";
            if (!code || returnedState !== state) {
              res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
              res.end(renderCallbackHtml(false, "Missing authorization code or state mismatch."));
              return;
            }
            void runWithServices(
              exchangeCodeForRootTokens(code, returnedState, codeVerifier).pipe(
                Effect.orElseSucceed(() => false),
              ),
            ).then((ok) => {
              res.writeHead(ok ? 200 : 502, { "Content-Type": "text/html; charset=utf-8" });
              res.end(
                renderCallbackHtml(
                  ok,
                  ok
                    ? "You are signed in to Meituan OIDC. You can close this window."
                    : "Could not complete Meituan OIDC token exchange. Please retry.",
                ),
              );
              if (ok) {
                void runWithServices(Deferred.succeed(completed, true));
              }
            });
          });
          server.once("error", (err) => {
            resume(Effect.fail(err));
          });
          server.listen(port, "127.0.0.1", () => {
            const address = server.address();
            const actualPort =
              typeof address === "object" && address !== null ? address.port : port;
            resume(Effect.succeed({ server, port: actualPort }));
          });
          return Effect.sync(() => {
            server.close();
          });
        },
      );

    const bound = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        let lastError: unknown;
        for (const port of callbackPorts) {
          const attempt = yield* listenOnPort(port).pipe(Effect.result);
          if (attempt._tag === "Success") return attempt.success;
          lastError = attempt.failure;
        }
        return yield* new MeituanOidcError({
          detail: "Could not bind a local Meituan OIDC callback port.",
          cause: lastError,
        });
      }),
      ({ server }) =>
        Effect.sync(() => {
          server.close();
        }),
    );

    const redirectUri = `http://localhost:${bound.port}/websso/oauth/callback?original-url=%2F`;
    const authorizeParams = fixedOidcParams();
    authorizeParams.set("scope", "profile");
    authorizeParams.set("response_type", "code");
    authorizeParams.set("client_id", clientId);
    authorizeParams.set("state", state);
    authorizeParams.set("code_challenge_method", "S256");
    authorizeParams.set("code_challenge", codeChallenge);
    authorizeParams.set("redirect_uri", redirectUri);

    return {
      authorizeUrl: `${origin}/sson/auth/oidc/v1/authorize?${authorizeParams.toString()}`,
      waitForCompletion: Deferred.await(completed),
    } satisfies MeituanOidcLoginSession;
  });
  const startLoginSession = Effect.suspend(() => startLoginSessionFn());

  const detectMtcurlOidcSdkDir = Effect.fn("MeituanOidcService.detectMtcurlOidcSdkDir")(
    function* () {
      return yield* mtcurlSdkDirLock.withPermits(1)(
        Effect.gen(function* () {
          const localSdkDir = path.join(home, ".local", "share", "mtcurl-oidc");
          let localSdkAlreadyCheckedMissing = false;
          const nowMs = yield* Clock.currentTimeMillis;
          if (
            cachedMtcurlSdkDir !== null &&
            nowMs >= cachedMtcurlSdkDir.checkedAtMs &&
            nowMs - cachedMtcurlSdkDir.checkedAtMs < MTCURL_SDK_DIR_CACHE_TTL_MS
          ) {
            if (cachedMtcurlSdkDir.dir === null) return null;
            const cachedExists = yield* fs
              .exists(oidcSdkPackagePath(cachedMtcurlSdkDir.dir))
              .pipe(Effect.orElseSucceed(() => false));
            if (cachedExists) return cachedMtcurlSdkDir.dir;
            localSdkAlreadyCheckedMissing = cachedMtcurlSdkDir.dir === localSdkDir;
          }

          if (!localSdkAlreadyCheckedMissing) {
            const localExists = yield* fs
              .exists(oidcSdkPackagePath(localSdkDir))
              .pipe(Effect.orElseSucceed(() => false));
            if (localExists) {
              cachedMtcurlSdkDir = {
                dir: localSdkDir,
                checkedAtMs: yield* Clock.currentTimeMillis,
              };
              return localSdkDir;
            }
          }

          const candidates: Array<string> = [];
          const nodeVersion = (node: string, env?: NodeJS.ProcessEnv) =>
            runner
              .run({
                command: node,
                args: ["--version"],
                cwd,
                timeout: "2 seconds",
                ...(env ? { env } : {}),
              })
              .pipe(
                Effect.map((result) => (result.code === 0 ? result.stdout.trim() : "")),
                Effect.orElseSucceed(() => ""),
              );
          const npm = yield* findModernNpm(hostEnv, nodeVersion).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (npm) {
            candidates.push(path.join(path.dirname(path.dirname(npm.node)), "lib"));
          }
          const npmRoot = yield* runner
            .run({
              command: npm ? path.join(path.dirname(npm.node), "npm") : "npm",
              args: ["root", "-g"],
              cwd,
              timeout: "3 seconds",
              ...(npm?.env ? { env: npm.env } : {}),
            })
            .pipe(
              Effect.map((result) => (result.code === 0 ? result.stdout.trim() : "")),
              Effect.orElseSucceed(() => ""),
            );
          if (npmRoot) {
            candidates.push(path.dirname(npmRoot));
          }
          let detected: string | null = null;
          for (const candidate of new Set(candidates)) {
            const exists = yield* fs
              .exists(oidcSdkPackagePath(candidate))
              .pipe(Effect.orElseSucceed(() => false));
            if (exists) {
              detected = candidate;
              break;
            }
          }
          cachedMtcurlSdkDir = { dir: detected, checkedAtMs: yield* Clock.currentTimeMillis };
          return detected;
        }),
      );
    },
  );

  const resolveMtcurlBin = Effect.fn("MeituanOidcService.resolveMtcurlBin")(function* () {
    return yield* mtcurlBinLock.withPermits(1)(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        if (
          cachedMtcurlBin !== null &&
          nowMs >= cachedMtcurlBin.checkedAtMs &&
          nowMs - cachedMtcurlBin.checkedAtMs < MTCURL_BIN_CACHE_TTL_MS
        ) {
          if (cachedMtcurlBin.path === null) return null;
          const exists = yield* fs
            .exists(cachedMtcurlBin.path)
            .pipe(Effect.orElseSucceed(() => false));
          if (exists) return cachedMtcurlBin.path;
        }
        const localBin = path.join(home, ".local", "bin");
        const envPath = hostEnv.PATH ? `${localBin}:${hostEnv.PATH}` : localBin;
        const resolved = yield* resolveCommandPath("mtcurl", {
          env: { ...hostEnv, PATH: envPath },
        }).pipe(Effect.orElseSucceed(() => null));
        cachedMtcurlBin = {
          path: resolved,
          checkedAtMs: yield* Clock.currentTimeMillis,
        };
        return resolved;
      }),
    );
  });

  const fetchWithMtcurl = Effect.fn("MeituanOidcService.fetchWithMtcurl")(
    function* (input: MeituanOidcMtcurlFetchInput) {
      const mtcurl = yield* resolveMtcurlBin();
      if (!mtcurl) return null;

      const sdkDir = yield* detectMtcurlOidcSdkDir();
      const appConfig = encodeUnknownJson({
        name: input.appName,
        client_id: input.clientId,
        base_url: input.baseUrl,
        auth_header_name: input.authHeaderName ?? "access-token",
        auth_env: "prod",
        url_patterns: [input.baseUrl],
      });
      const args: Array<string> = [
        "--auth-mode",
        "local-oidc",
        "--non-interactive",
        "--format",
        "envelope",
        "--app-config",
        appConfig,
      ];
      if (sdkDir) {
        args.push("--oidc-sdk-dir", sdkDir);
      }
      for (const [key, value] of Object.entries(input.headers ?? {})) {
        args.push("-H", `${key}: ${value}`);
      }
      args.push(input.url);

      const result = yield* runner
        .run({
          command: mtcurl,
          args,
          cwd,
          timeout: "10 seconds",
          maxOutputBytes: 1_000_000,
          outputMode: "truncate",
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (!result || result.code !== 0 || result.timedOut) return null;

      const decoded = yield* decodeMtcurlEnvelope(result.stdout.trim()).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (!decoded) return null;
      const body =
        typeof decoded.body === "string"
          ? decoded.body
          : decoded.body === undefined
            ? ""
            : encodeUnknownJson(decoded.body);
      return { status: decoded.status_code, body } satisfies MeituanOidcMtcurlFetchResult;
    },
    (effect) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
  );

  const readStatus = readStored().pipe(
    Effect.map((stored): MeituanOidcSessionSnapshot => {
      const authenticated = Boolean(stored?.access_token?.trim() || stored?.refresh_token?.trim());
      const rawMis = authenticated
        ? ((stored?.access_token ? extractMisFromToken(stored.access_token) : null) ??
          (stored?.id_token ? extractMisFromToken(stored.id_token) : null))
        : null;
      const mis = rawMis ? readMis({ mis: rawMis }) || null : null;
      return {
        authenticated,
        modifiedAt:
          authenticated && typeof stored?.modified_at === "number" ? stored.modified_at : null,
        mis,
      };
    }),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );

  const syncMcmToken = Effect.gen(function* () {
    const mcmPath = yield* resolveCommandPath("mcm", { env: hostEnv }).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!mcmPath) return false;
    const token = yield* tokenExchange(MEITUAN_OIDC_AUDIENCE_MCM, { forceRefresh: true }).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!token) return false;
    const invocation = yield* resolveCliNode(mcmPath, ["login", "--token", token], hostEnv).pipe(
      Effect.orElseSucceed(() => null),
    );
    const result = yield* runner
      .run({
        command: invocation?.command ?? mcmPath,
        args: invocation?.args ?? ["login", "--token", token],
        cwd,
        timeout: "20 seconds",
        ...(invocation?.env ? { env: invocation.env } : {}),
      })
      .pipe(Effect.orElseSucceed(() => null));
    return result !== null && result.code === 0 && !result.timedOut;
  }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path));

  const keepaliveTick = Effect.fn("MeituanOidcService.keepaliveTick")(
    function* () {
      const saved = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
      const hasMeituanOidcUsage = Object.values(saved?.usageLimitSources ?? {}).some(
        (source) => source.enabled && source.kind === "http" && source.format === "meituanOidc",
      );
      const meituanEnabled = saved?.meituanIntegrationEnabled === true;
      if (!meituanEnabled && !hasMeituanOidcUsage) return;

      yield* refreshRootSession.pipe(Effect.ignoreCause({ log: true }));

      if (saved && isMeituanServiceEnabled(saved, "requirements")) {
        const mcmPath = yield* resolveCommandPath("mcm", { env: hostEnv }).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (mcmPath) {
          const invocation = yield* resolveCliNode(mcmPath, ["refresh"], hostEnv).pipe(
            Effect.orElseSucceed(() => null),
          );
          const refreshed = yield* runner
            .run({
              command: invocation?.command ?? mcmPath,
              args: invocation?.args ?? ["refresh"],
              cwd,
              timeout: "20 seconds",
              ...(invocation?.env ? { env: invocation.env } : {}),
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (!refreshed || refreshed.code !== 0 || refreshed.timedOut) {
            yield* syncMcmToken.pipe(Effect.ignoreCause({ log: true }));
          }
        }
      }
    },
    (effect) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      ),
  );

  const startKeepalive = Effect.gen(function* () {
    yield* keepaliveTick().pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));
    yield* Effect.forever(
      Effect.sleep(KEEPALIVE_INTERVAL).pipe(
        Effect.andThen(keepaliveTick()),
        Effect.ignoreCause({ log: true }),
      ),
    ).pipe(Effect.forkIn(scope));
  });

  return {
    readStatus,
    refreshRootSession,
    tokenExchange,
    invalidateAudience,
    syncMcmToken,
    startLoginSession,
    fetchWithMtcurl,
    startKeepalive,
  } satisfies MeituanOidcServiceShape;
});

export const layer = Layer.effect(MeituanOidcService, makeMeituanOidcService());
