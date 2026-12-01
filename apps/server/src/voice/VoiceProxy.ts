// @effect-diagnostics nodeBuiltinImport:off -- the voice service's link file sits in the user's home, which Effect's Path does not expose.
import * as NodeOS from "node:os";
import { AuthSessionId, VOICE_ROUTE_PREFIX, VoiceAccessSigningKeyError } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpMethod,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as PayloadSigner from "../auth/PayloadSigner.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import { requestUrl } from "../requestUrl.ts";
import { VoiceAttestations } from "./VoiceAttestations.ts";

const SIGNING_SECRET_NAME = "voice-access-signing-key";
// The phone renews the URL while connected, on each connect and when the proxy answers 401; the
// background upload keeps it while offline. Revoking the session that asked for it ends it at once.
const ACCESS_TTL_MS = 24 * 60 * 60_000;
// `cloud`: the voice service fetches the phone a token for gils-voice, see tools/voice-server.
const VOICE_API_PATH = /^\/v1\/(info|cloud|jobs\/[^/]+(\/(ack|retry|claim|send))?|live\/[^/]+)$/;

/** Written by the voice service at start; it only sends into the environment it names. */
const VoiceLinkFile = Schema.Struct({
  url: Schema.String,
  token: Schema.String,
  environmentId: Schema.String,
});
export type VoiceLinkFile = typeof VoiceLinkFile.Type;
const decodeVoiceLinkFile = Schema.decodeUnknownOption(Schema.fromJsonString(VoiceLinkFile));

export class VoiceLink extends Context.Service<
  VoiceLink,
  { readonly read: Effect.Effect<VoiceLinkFile | null> }
>()("t3/voice/VoiceProxy/VoiceLink") {}

/** Read per request, so the service can start, stop or move ports while T3 runs. */
export const layerVoiceLink = Layer.effect(
  VoiceLink,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const linkPath =
      Option.getOrUndefined(yield* Config.String("T3CODE_VOICE_LINK").pipe(Config.option)) ??
      path.join(NodeOS.homedir(), ".t3-voice", "t3-link.json");
    return {
      read: fileSystem.readFileString(linkPath).pipe(
        Effect.map((text) => Option.getOrNull(decodeVoiceLinkFile(text))),
        Effect.orElseSucceed(() => null),
      ),
    };
  }),
);

/**
 * Whether the session a voice URL was issued to is still signed in. Only a revoke ends it: phone
 * sessions that cannot renew in place last an hour and the phone moves on to a fresh one, while
 * dictation recorded under the old one must still upload for the URL's own lifetime.
 */
export class VoiceAccessSessions extends Context.Service<
  VoiceAccessSessions,
  { readonly isActive: (sessionId: AuthSessionId) => Effect.Effect<boolean> }
>()("t3/voice/VoiceProxy/VoiceAccessSessions") {}

export const makeVoiceAccessSessions = Effect.gen(function* () {
  const sessions = yield* AuthSessions.AuthSessionRepository;
  return {
    isActive: Effect.fn("VoiceAccessSessions.isActive")(
      function* (sessionId: AuthSessionId) {
        const row = yield* sessions.getById({ sessionId });
        return Option.isSome(row) && row.value.revokedAt === null;
      },
      Effect.orElseSucceed(() => false),
    ),
  } satisfies VoiceAccessSessions["Service"];
});

export const layerVoiceAccessSessions = Layer.effect(
  VoiceAccessSessions,
  makeVoiceAccessSessions,
).pipe(Layer.provide(AuthSessions.layer));

/** The link counts only for the environment the service sends into. */
const currentLink = Effect.gen(function* () {
  const link = yield* (yield* VoiceLink).read;
  if (!link) return null;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  return link.environmentId === environmentId ? link : null;
});

const VoiceAccessClaims = Schema.Struct({
  version: Schema.Literal(2),
  kind: Schema.Literal("voice"),
  expiresAt: Schema.Number,
  sessionId: AuthSessionId,
});
const voiceAccessClaimsJson = Schema.fromJsonString(VoiceAccessClaims);
const decodeVoiceAccessClaims = Schema.decodeUnknownOption(voiceAccessClaimsJson);
const encodeVoiceAccessClaims = Schema.encodeSync(voiceAccessClaimsJson);

const loadSigningSecret = Effect.gen(function* () {
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  return yield* secretStore.getOrCreateRandom(SIGNING_SECRET_NAME, 32);
});

export const issueVoiceAccessUrl = Effect.fn("VoiceProxy.issueAccessUrl")(function* (
  sessionId: AuthSessionId,
) {
  if (!(yield* currentLink)) return { relativeUrl: null };
  const secret = yield* loadSigningSecret.pipe(
    Effect.mapError((cause) => new VoiceAccessSigningKeyError({ cause })),
  );
  const encodedPayload = base64UrlEncode(
    encodeVoiceAccessClaims({
      version: 2,
      kind: "voice",
      expiresAt: (yield* Clock.currentTimeMillis) + ACCESS_TTL_MS,
      sessionId,
    }),
  );
  const signature = yield* (yield* PayloadSigner.fromSecret(secret)).sign(encodedPayload);
  return { relativeUrl: `${VOICE_ROUTE_PREFIX}/${encodedPayload}.${signature}` };
});

function decodeClaims(encodedPayload: string): typeof VoiceAccessClaims.Type | null {
  try {
    return Option.getOrNull(decodeVoiceAccessClaims(base64UrlDecodeUtf8(encodedPayload)));
  } catch {
    return null;
  }
}

export const isValidToken = Effect.fn("VoiceProxy.isValidToken")(function* (token: string) {
  const [encodedPayload, signature, unexpectedSegment] = token.split(".");
  if (!encodedPayload || !signature || unexpectedSegment) return false;
  const secret = yield* loadSigningSecret.pipe(Effect.orElseSucceed(() => null));
  if (!secret) return false;
  if (!(yield* (yield* PayloadSigner.fromSecret(secret)).verify(encodedPayload, signature))) {
    return false;
  }
  const claims = decodeClaims(encodedPayload);
  if (claims === null || claims.expiresAt <= (yield* Clock.currentTimeMillis)) return false;
  return yield* (yield* VoiceAccessSessions).isActive(claims.sessionId);
});

const notFound = () => HttpServerResponse.text("Not Found", { status: 404 });
// Not 404: the phone takes that for a lost job. It retries and renews the URL instead.
const unauthorized = () => HttpServerResponse.text("Unauthorized", { status: 401 });

const MAX_META_LINE_BYTES = 256 * 1024;
const MAX_HANDOVER_BYTES = 64 * 1024;
const JOB_PATH = /^\/v1\/jobs\/([^/]+)(?:\/(send))?$/;

const UploadMeta = Schema.Struct({
  mode: Schema.String,
  threadId: Schema.optional(Schema.String),
  speaker: Schema.optional(Schema.String),
});
const decodeUploadMeta = Schema.decodeUnknownOption(Schema.fromJsonString(UploadMeta));
const HandoverTarget = Schema.Struct({ threadId: Schema.String });
const decodeHandoverTarget = Schema.decodeUnknownOption(Schema.fromJsonString(HandoverTarget));

/**
 * Passes an upload through unchanged and notes its first line, the job's metadata, as dictation
 * this signed-in phone made. Its speaker is the name the phone's session gives, as for typed text.
 */
const attestUpload = <E>(
  attestations: VoiceAttestations["Service"],
  jobId: string,
  body: Stream.Stream<Uint8Array, E>,
) => {
  const decoder = new TextDecoder();
  let line = "";
  let done = false;
  return body.pipe(
    Stream.tap((chunk) => {
      if (done) return Effect.void;
      const text = decoder.decode(chunk, { stream: true });
      const newline = text.indexOf("\n");
      line += newline === -1 ? text : text.slice(0, newline);
      if (newline === -1 && line.length <= MAX_META_LINE_BYTES) return Effect.void;
      done = true;
      const meta = decodeUploadMeta(line);
      if (
        newline === -1 ||
        Option.isNone(meta) ||
        (meta.value.mode !== "send" && meta.value.mode !== "draft")
      ) {
        return Effect.void;
      }
      return attestations.recordUpload(jobId, {
        threadId: meta.value.mode === "send" ? (meta.value.threadId ?? "") : "",
        speaker: meta.value.speaker,
      });
    }),
  );
};

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
  const rest = url.value.pathname.slice(`${VOICE_ROUTE_PREFIX}/`.length);
  const separator = rest.indexOf("/");
  if (separator <= 0) return notFound();
  const apiPath = rest.slice(separator);
  if (!VOICE_API_PATH.test(apiPath)) return notFound();
  if (!(yield* isValidToken(rest.slice(0, separator)))) return unauthorized();
  const method = request.method;
  if (!HttpMethod.isHttpMethod(method)) {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }
  const link = yield* currentLink;
  if (!link) return HttpServerResponse.text("Voice service is not running", { status: 503 });

  const attestations = yield* Effect.serviceOption(VoiceAttestations);
  const job = JOB_PATH.exec(apiPath);
  const contentType = request.headers["content-type"] ?? "application/octet-stream";
  let body: (self: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest = (
    self,
  ) => self;
  if (method === "POST" && job?.[2] === "send") {
    // A draft names its thread when it is handed over: a small JSON body.
    const text = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
    if (text.length > MAX_HANDOVER_BYTES) {
      return HttpServerResponse.text("Payload Too Large", { status: 413 });
    }
    const target = decodeHandoverTarget(text);
    if (Option.isSome(attestations) && Option.isSome(target) && job[1] !== undefined) {
      yield* attestations.value.recordHandover(job[1], target.value.threadId);
    }
    body = HttpClientRequest.bodyText(text, contentType);
  } else if (method !== "GET" && method !== "HEAD") {
    const stream =
      method === "PUT" && job !== null && job[2] === undefined && Option.isSome(attestations)
        ? attestUpload(attestations.value, job[1]!, request.stream)
        : request.stream;
    body = HttpClientRequest.bodyStream(stream, { contentType });
  }
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const upstreamRequest = HttpClientRequest.make(method)(
    `${link.url}${apiPath}${url.value.search}`,
  ).pipe(HttpClientRequest.setHeaders({ authorization: `Bearer ${link.token}` }), body);
  return yield* httpClient.execute(upstreamRequest).pipe(
    Effect.map((response) =>
      HttpServerResponse.stream(response.stream, {
        status: response.status,
        contentType: response.headers["content-type"] ?? "application/octet-stream",
        headers: { "cache-control": "no-store" },
      }),
    ),
    Effect.tapError((cause) =>
      Effect.logWarning("Voice service request failed.", { reason: cause.reason._tag }),
    ),
    Effect.orElseSucceed(() =>
      HttpServerResponse.text("Voice service is not reachable", { status: 502 }),
    ),
  );
});

// The signed path carries the access token, so spans and request logs record it as REDACTED.
export const layerRoute = HttpRouter.add("*", `${VOICE_ROUTE_PREFIX}/*`, handler, {
  redactedParams: ["*"],
});
