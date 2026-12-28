import { SignedHttpError } from "@t3tools/extension-api";
import type {
  SignedHttpMultipartPart,
  SignedHttpRequest,
  SignedHttpResponse,
  SignedHttpClient as SignedHttpClientShape,
} from "@t3tools/extension-api/server";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

/**
 * The credential a signed request carries: auth headers for one exact request. Whoever holds the
 * server's binding to a remote provides it; the client knows nothing about that remote's routes.
 */
export class SignedHttpCredential extends Context.Service<
  SignedHttpCredential,
  {
    readonly baseUrl: Effect.Effect<Option.Option<string>>;
    /**
     * Headers for one request of `method` to exactly `url` with `body`; None without a credential.
     * With `account`, None too unless the credential it would sign with is that account's, judged
     * from the same read of the credential that signs (see `SigningAccount`).
     */
    readonly authorize: (input: {
      readonly url: string;
      readonly method: string;
      readonly body: Uint8Array | undefined;
      readonly label: string | undefined;
      readonly account?: string | undefined;
    }) => Effect.Effect<Option.Option<Readonly<Record<string, string>>>>;
    /** Whether a refusal's error code means the credential is dead until the next sign-in. */
    readonly isDeadCredentialCode: (code: string) => boolean;
    /**
     * Drops the credential `signedWith` (headers `authorize` gave) came from, if still held; `code`
     * is the refusal's dead-credential code.
     */
    readonly forget: (
      signedWith: Readonly<Record<string, string>>,
      code: string,
    ) => Effect.Effect<void>;
    /** What a caller is told when `authorize` has no credential; says how to get one. */
    readonly missingCredentialMessage?: string;
  }
>()("t3/signedHttp/SignedHttpClient/SignedHttpCredential") {}

export class SignedHttpClient extends Context.Service<SignedHttpClient, SignedHttpClientShape>()(
  "t3/signedHttp/SignedHttpClient",
) {}

/**
 * The account a signed request must be made as, for the request's own fiber: the credential refuses
 * to sign as anyone else. Unset, it signs as whoever is bound. The runtime add-on's context sets it
 * to its authorization's account, so a binding that changed since never signs for the add-on.
 */
export const SigningAccount = Context.Reference<string | undefined>(
  "t3/signedHttp/SignedHttpClient/SigningAccount",
  { defaultValue: () => undefined },
);

const DEFAULT_TIMEOUT_MILLIS = 15_000;
const encoder = new TextEncoder();

const fail = (
  reason: SignedHttpError["reason"],
  message: string,
  extra?: { readonly status?: number; readonly code?: string | undefined },
) =>
  new SignedHttpError({
    reason,
    message,
    ...(extra?.status === undefined ? {} : { status: extra.status }),
    ...(extra?.code === undefined ? {} : { code: extra.code }),
  });

/** `base` plus `path` and a key-sorted query; refuses any path that could leave `base`. */
const signedRequestUrl = (base: string, request: SignedHttpRequest): string => {
  const { path } = request;
  if (!path.startsWith("/") || path.startsWith("//") || /[?#\\]/u.test(path)) {
    throw new Error(`A signed request path must be a plain absolute path, got "${path}".`);
  }
  const params = new URLSearchParams();
  for (const key of Object.keys(request.query ?? {}).toSorted()) {
    const value = request.query?.[key];
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(key, String(item));
  }
  const query = params.toString();
  return `${base}${path}${query === "" ? "" : `?${query}`}`;
};

const quoted = (value: string) => value.replaceAll(/["\r\n\\]/gu, "_");

/** One multipart body, serialized here so the bytes signed are the bytes sent. */
const encodeMultipart = (parts: ReadonlyArray<SignedHttpMultipartPart>) => {
  const boundary = `----signed${bytesToHex(randomBytes(16))}`;
  const chunks: Array<Uint8Array> = [];
  for (const part of parts) {
    const disposition = `Content-Disposition: form-data; name="${quoted(part.name)}"`;
    if ("value" in part) {
      chunks.push(encoder.encode(`--${boundary}\r\n${disposition}\r\n\r\n${part.value}\r\n`));
    } else {
      chunks.push(
        encoder.encode(
          `--${boundary}\r\n${disposition}; filename="${quoted(part.filename)}"\r\nContent-Type: ${quoted(part.contentType)}\r\n\r\n`,
        ),
        part.data,
        encoder.encode("\r\n"),
      );
    }
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`));
  const body = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
};

const encodeBody = (request: SignedHttpRequest) => {
  if (request.json !== undefined && request.multipart !== undefined) {
    throw new Error("A signed request takes `json` or `multipart`, not both.");
  }
  if (request.multipart !== undefined) return encodeMultipart(request.multipart);
  if (request.json !== undefined) {
    return { body: encoder.encode(JSON.stringify(request.json)), contentType: "application/json" };
  }
  return undefined;
};

const ErrorCode = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.:-]{1,64}$/u));
const ErrorBody = Schema.Union([
  Schema.Struct({ code: ErrorCode }),
  Schema.Struct({ error: Schema.Struct({ code: ErrorCode }) }),
]);
const decodeErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBody));

/** The remote's stable error code from a JSON body, if it carried one. */
const errorCode = (body: Uint8Array) =>
  Option.getOrUndefined(
    Option.map(decodeErrorBody(new TextDecoder().decode(body)), (decoded) =>
      "code" in decoded ? decoded.code : decoded.error.code,
    ),
  );

/** The most body a signed response may carry; past it the request is aborted. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;

/** The response body, read up to `MAX_BODY_BYTES`. */
const readCappedBody = Effect.fn("SignedHttpClient.readCappedBody")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const declared = Number(response.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return yield* Effect.fail("too-large" as const);
  }
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  yield* response.stream.pipe(
    Stream.runForEach((chunk) => {
      size += chunk.byteLength;
      if (size > MAX_BODY_BYTES) return Effect.fail("too-large" as const);
      chunks.push(chunk);
      return Effect.void;
    }),
    // A redirect or a 204 has no body at all.
    Effect.catchIf(
      (error) => error !== "too-large" && error.reason._tag === "EmptyBodyError",
      () => Effect.void,
    ),
  );
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
});

const make = Effect.gen(function* () {
  const credential = yield* SignedHttpCredential;
  const http = yield* HttpClient.HttpClient;

  const execute: SignedHttpClientShape["execute"] = Effect.fn("SignedHttpClient.execute")(
    function* (request) {
      const base = yield* credential.baseUrl;
      if (Option.isNone(base)) return yield* fail("not-configured", "No remote is configured.");
      const url = signedRequestUrl(base.value, request);
      const encoded = encodeBody(request);
      const account = yield* SigningAccount;
      const headers = yield* credential.authorize({
        url,
        method: request.method,
        body: encoded?.body,
        label: request.label,
        ...(account === undefined ? {} : { account }),
      });
      if (Option.isNone(headers)) {
        return yield* fail(
          "not-configured",
          credential.missingCredentialMessage ?? "This server is not signed in to the remote.",
        );
      }
      const outgoing = HttpClientRequest.make(request.method)(url).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.setHeaders({ ...request.headers, ...headers.value }),
        encoded === undefined
          ? (unchanged) => unchanged
          : HttpClientRequest.bodyUint8Array(encoded.body, encoded.contentType),
      );
      const timeoutMillis = request.timeoutMillis ?? DEFAULT_TIMEOUT_MILLIS;
      const startedAt = yield* Clock.currentTimeMillis;
      const unreachable = () => fail("unreachable", "The remote could not be reached.");
      const answer = yield* http.execute(outgoing).pipe(
        // Redirects come back as answers: a presigned link is the caller's to hand on.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeout(timeoutMillis),
        Effect.mapError(unreachable),
      );
      // The status is settled by the headers: a refusal whose body never arrives is still one.
      const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
      const body = yield* readCappedBody(answer).pipe(
        Effect.timeout(Math.max(0, timeoutMillis - elapsed)),
        Effect.result,
      );
      if (body._tag === "Failure" && answer.status < 400) return yield* unreachable();
      const response = {
        status: answer.status,
        headers: answer.headers,
        body: body._tag === "Success" ? body.success : new Uint8Array(),
      };
      const code = response.status >= 400 ? errorCode(response.body) : undefined;
      const dead = code !== undefined && credential.isDeadCredentialCode(code);
      if (response.status === 401 || dead) {
        // Only a dead-credential code drops the binding: a bare 401 may be this route's own
        // refusal, and dropping the binding would sign out everything else that uses it.
        if (dead) yield* credential.forget(headers.value, code);
        yield* Effect.logWarning("the remote refused this server's credential", {
          status: response.status,
          code,
        });
        return yield* fail("sign-in-required", "Sign in again to reach the remote.", {
          status: response.status,
          code,
        });
      }
      return {
        status: response.status,
        headers: response.headers,
        body: response.body,
      } satisfies SignedHttpResponse;
    },
  );

  const json: SignedHttpClientShape["json"] = (request, schema) =>
    execute(request).pipe(
      Effect.flatMap((response) => {
        if (response.status < 200 || response.status > 299) {
          const code = errorCode(response.body);
          return Effect.fail(
            fail("refused", `The remote answered ${response.status}${code ? ` (${code})` : ""}.`, {
              status: response.status,
              code,
            }),
          );
        }
        return Schema.decodeEffect(Schema.fromJsonString(schema as Schema.Decoder<never>))(
          new TextDecoder().decode(response.body),
        ).pipe(
          Effect.mapError(() =>
            fail("invalid-response", "The remote's answer did not have the expected shape.", {
              status: response.status,
            }),
          ),
        );
      }),
      Effect.withSpan("SignedHttpClient.json"),
    );

  return SignedHttpClient.of({ baseUrl: credential.baseUrl, execute, json });
});

export const layer = Layer.effect(SignedHttpClient, make);

/** The client over fetch. */
export const layerLive = layer.pipe(Layer.provide(FetchHttpClient.layer));
