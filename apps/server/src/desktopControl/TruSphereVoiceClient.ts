// Acts only as the signed-in user (NIP-98 + `X-Kev-Binding`). TruSphere returns short-lived session
// credentials; no provider master key ever enters The Hub. `TANDEM_VOICE_MOCK_URL` (loopback only)
// points at a local mock and skips the binding.
import * as NodeOS from "node:os";

import {
  TruSphereVoiceAvailability,
  TruSphereVoiceSessionGrant,
  TruSphereVoiceUsageInput,
  TruSphereVoiceUsageSummary,
  UNAVAILABLE_VOICE_AVAILABILITY,
} from "@t3tools/contracts/tandemVoice";
import * as Config from "effect/Config";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as KevBinding from "../bots/KevBinding.ts";
import * as ServerSettings from "../serverSettings.ts";

const REQUEST_TIMEOUT = "15 seconds";
const AVAILABILITY_CACHE_MS = 60_000;
const AVAILABILITY_PATH = "/api/v1/trucode/voice/availability";
const SESSIONS_PATH = "/api/v1/trucode/voice/sessions";

const AvailabilityEnvelope = Schema.Struct({
  success: Schema.Literal(true),
  data: TruSphereVoiceAvailability,
});
const decodeAvailability = Schema.decodeUnknownEffect(AvailabilityEnvelope);

const SessionGrantEnvelope = Schema.Struct({
  success: Schema.Literal(true),
  data: TruSphereVoiceSessionGrant,
});
const decodeSessionGrant = Schema.decodeUnknownEffect(SessionGrantEnvelope);

const UsageSummaryEnvelope = Schema.Struct({
  success: Schema.Literal(true),
  data: TruSphereVoiceUsageSummary,
});
const decodeUsageSummary = Schema.decodeUnknownEffect(UsageSummaryEnvelope);

const SessionCreateBody = Schema.Struct({
  provider: Schema.String,
  model: Schema.optionalKey(Schema.String),
  deviceLabel: Schema.optionalKey(Schema.String),
  resumptionHandle: Schema.optionalKey(Schema.String),
});
const encodeSessionCreate = Schema.encodeEffect(Schema.fromJsonString(SessionCreateBody));
const encodeUsageInput = Schema.encodeEffect(Schema.fromJsonString(TruSphereVoiceUsageInput));

export class TruSphereVoiceError extends Schema.TaggedError<TruSphereVoiceError>()(
  "TruSphereVoiceError",
  {
    code: Schema.String,
    message: Schema.String,
    status: Schema.optionalKey(Schema.Int),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}

export class TruSphereVoiceClient extends Context.Service<
  TruSphereVoiceClient,
  {
    /** Whether TruSphere allows the signed-in user to use live voice providers. Never fails. */
    readonly getAvailability: (options?: {
      readonly fresh?: boolean;
    }) => Effect.Effect<TruSphereVoiceAvailability>;
    /** Ask TruSphere for a short-lived voice session credential. Never returns a master key. */
    readonly createSession: (input: {
      readonly provider: string;
      readonly model?: string;
      readonly resumptionHandle?: string;
    }) => Effect.Effect<TruSphereVoiceSessionGrant, TruSphereVoiceError>;
    /** Report session duration & token usage back to TruSphere. Best-effort; never throws. */
    readonly reportUsage: (
      sessionId: string,
      usage: TruSphereVoiceUsageInput,
    ) => Effect.Effect<Option.Option<TruSphereVoiceUsageSummary>>;
  }
>()("t3/desktopControl/TruSphereVoiceClient") {}

function loopbackMockBase(configured: string): string | null {
  const raw = configured.trim();
  if (!raw || !URL.canParse(raw)) return null;
  const parsed = new URL(raw);
  if (parsed.protocol !== "http:") return null;
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) return null;
  return parsed.toString().replace(/\/+$/u, "");
}

const encoder = new TextEncoder();

const make = Effect.gen(function* () {
  const mock = loopbackMockBase(
    yield* Config.String("TANDEM_VOICE_MOCK_URL").pipe(Config.withDefault("")),
  );
  const settings = yield* ServerSettings.ServerSettingsService;
  const binding = yield* KevBinding.KevBinding;
  const http = yield* HttpClient.HttpClient;
  const deviceLabel = NodeOS.hostname().trim().slice(0, 64) || undefined;

  let cachedAvailability: {
    readonly value: TruSphereVoiceAvailability;
    readonly expiresAt: number;
  } | null = null;

  yield* binding.onAccountChange(() =>
    Effect.sync(() => {
      cachedAvailability = null;
    }),
  );

  const resolveEndpoint = Effect.fn("TruSphereVoiceClient.resolveEndpoint")(function* (
    path: string,
  ) {
    if (mock !== null) {
      return { url: `${mock}${path}`, isMock: true as const };
    }
    const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const base = current ? KevBinding.truSphereBase(current.teamRelayTruSphereUrl) : null;
    if (base === null) return null;
    return { url: `${base}${path}`, isMock: false as const };
  });

  const authorizedHeaders = (input: {
    readonly url: string;
    readonly method: "GET" | "POST";
    readonly body: Uint8Array | undefined;
    readonly isMock: boolean;
  }) => {
    if (input.isMock) {
      return Effect.succeedSome<Readonly<Record<string, string>>>({});
    }
    return binding.authorizeRequest({
      url: input.url,
      method: input.method,
      body: input.body,
      bot: "tandem-voice",
    });
  };

  const getAvailability: TruSphereVoiceClient["Service"]["getAvailability"] = Effect.fn(
    "TruSphereVoiceClient.getAvailability",
  )(function* (options) {
    const now = yield* Clock.currentTimeMillis;
    if (!options?.fresh && cachedAvailability !== null && cachedAvailability.expiresAt > now) {
      return cachedAvailability.value;
    }

    const target = yield* resolveEndpoint(AVAILABILITY_PATH);
    if (target === null) {
      return UNAVAILABLE_VOICE_AVAILABILITY;
    }

    const headers = yield* authorizedHeaders({
      url: target.url,
      method: "GET",
      body: undefined,
      isMock: target.isMock,
    });
    if (Option.isNone(headers)) {
      return UNAVAILABLE_VOICE_AVAILABILITY;
    }

    const response = yield* http
      .execute(
        HttpClientRequest.get(target.url).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.setHeaders(headers.value),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.option,
      );

    if (Option.isNone(response) || response.value.status < 200 || response.value.status >= 300) {
      return UNAVAILABLE_VOICE_AVAILABILITY;
    }

    const decoded = yield* response.value.json.pipe(
      Effect.flatMap(decodeAvailability),
      Effect.option,
    );
    if (Option.isNone(decoded)) {
      return UNAVAILABLE_VOICE_AVAILABILITY;
    }

    cachedAvailability = {
      value: decoded.value.data,
      expiresAt: now + AVAILABILITY_CACHE_MS,
    };
    return decoded.value.data;
  });

  const createSession: TruSphereVoiceClient["Service"]["createSession"] = Effect.fn(
    "TruSphereVoiceClient.createSession",
  )(function* (input) {
    const target = yield* resolveEndpoint(SESSIONS_PATH);
    if (target === null) {
      return yield* new TruSphereVoiceError({
        code: "VOICE_TRUSPHERE_UNAVAILABLE",
        message: "Sign in to TruSphere to use live voice.",
      });
    }

    const bodyJson = yield* encodeSessionCreate({
      provider: input.provider,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(deviceLabel !== undefined ? { deviceLabel } : {}),
      ...(input.resumptionHandle !== undefined ? { resumptionHandle: input.resumptionHandle } : {}),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new TruSphereVoiceError({
            code: "VOICE_INVALID_REQUEST",
            message: "Could not encode voice session request.",
            cause,
          }),
      ),
    );
    const body = encoder.encode(bodyJson);

    const headers = yield* authorizedHeaders({
      url: target.url,
      method: "POST",
      body,
      isMock: target.isMock,
    });
    if (Option.isNone(headers)) {
      return yield* new TruSphereVoiceError({
        code: "VOICE_NOT_SIGNED_IN",
        message: "TruSphere sign-in is required for live voice.",
      });
    }

    const response = yield* http
      .execute(
        HttpClientRequest.post(target.url).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.setHeaders(headers.value),
          HttpClientRequest.bodyUint8Array(body, "application/json"),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new TruSphereVoiceError({
              code: "VOICE_TRUSPHERE_UNREACHABLE",
              message: "Could not reach TruSphere to start a voice session.",
              cause,
            }),
        ),
      );

    const json = yield* response.json.pipe(Effect.orElseSucceed(() => null));
    if (response.status < 200 || response.status >= 300) {
      const errObj =
        json !== null && typeof json === "object" ? (json as Record<string, unknown>) : null;
      const code = typeof errObj?.code === "string" ? errObj.code : "VOICE_SESSION_REFUSED";
      const message =
        typeof errObj?.error === "string"
          ? errObj.error
          : `TruSphere refused voice session (HTTP ${response.status}).`;
      if (KevBinding.DEAD_BINDING_CODES.has(code)) {
        yield* binding.forget(headers.value, code);
      }
      return yield* new TruSphereVoiceError({
        code,
        message,
        status: response.status,
      });
    }

    const decoded = yield* decodeSessionGrant(json).pipe(
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- the decode error quotes the grant, which holds the session token.
          new TruSphereVoiceError({
            code: "VOICE_INVALID_GRANT",
            message: "TruSphere returned an unusable voice session grant.",
            status: response.status,
          }),
      ),
    );
    return decoded.data;
  });

  const reportUsage: TruSphereVoiceClient["Service"]["reportUsage"] = Effect.fn(
    "TruSphereVoiceClient.reportUsage",
  )(function* (sessionId, usage) {
    const target = yield* resolveEndpoint(
      `${SESSIONS_PATH}/${encodeURIComponent(sessionId)}/usage`,
    );
    if (target === null) return Option.none();

    const encoded = yield* encodeUsageInput(usage).pipe(Effect.option);
    if (Option.isNone(encoded)) return Option.none();
    const body = encoder.encode(encoded.value);

    const headers = yield* authorizedHeaders({
      url: target.url,
      method: "POST",
      body,
      isMock: target.isMock,
    });
    if (Option.isNone(headers)) return Option.none();

    const response = yield* http
      .execute(
        HttpClientRequest.post(target.url).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.setHeaders(headers.value),
          HttpClientRequest.bodyUint8Array(body, "application/json"),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.option,
      );
    if (Option.isNone(response) || response.value.status < 200 || response.value.status >= 300) {
      return Option.none();
    }
    const decoded = yield* response.value.json.pipe(
      Effect.flatMap(decodeUsageSummary),
      Effect.option,
    );
    return Option.map(decoded, (d) => d.data);
  });

  return TruSphereVoiceClient.of({
    getAvailability,
    createSession,
    reportUsage,
  });
});

export const layer = Layer.effect(TruSphereVoiceClient, make);
