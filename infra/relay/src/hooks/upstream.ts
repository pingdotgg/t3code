import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpMethod from "effect/http/HttpMethod";
import * as HttpTraceContext from "effect/http/HttpTraceContext";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import { withoutRedirects } from "../environments/EnvironmentConnector.ts";

const RELAY_DELIVERY_ID_HEADER = "x-t3-relay-delivery-id";
const RELAY_RECEIVED_AT_HEADER = "x-t3-relay-received-at";
const MAX_RESPONSE_BYTES = 64 * 1024;
const RELAY_HOOK_UPSTREAM_TIMEOUT_MS = 8_000;
// Cloudflare answers 530 when the tunnel for a hostname has no connected origin.
export const TUNNEL_OFFLINE_STATUS = 530;

export interface UpstreamHook {
  readonly id: string;
  readonly receivedAt: string;
  readonly method: string;
  /** Percent-encoded path segments; decoded, checked and re-encoded before they reach a URL. */
  readonly rawHookId: string;
  readonly rawToken: string;
  /** Without the leading `?`. */
  readonly query: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export interface UpstreamResponse {
  readonly status: number;
  readonly contentType: string | undefined;
  readonly outcome: string | undefined;
  readonly body: Uint8Array;
}

const OUTCOME_PATTERN = /^[a-z_]{1,32}$/;

// A hook id is `scheduled-task:<id>` or `wf-<workflow>.<trigger>` with both names
// percent-encoded, so a decoded id may itself hold escapes. Tokens are base64url or a UUID.
const HOOK_ID_PATTERN = /^(?:[A-Za-z0-9\-_.~!*'():]|%[0-9A-Fa-f]{2})+$/;
const HOOK_TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;
const DOT_SEGMENT_PATTERN = /^\.+$/;

const decodeSegment = (raw: string, pattern: RegExp) => {
  try {
    const decoded = decodeURIComponent(raw);
    return pattern.test(decoded) && !DOT_SEGMENT_PATTERN.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
};

/**
 * Decodes a hook URL's id and token segments once. Null when either could name anything but a
 * single path segment: separators, backslashes, dot segments, control or non-ASCII characters.
 */
export const decodeHookSegments = (rawHookId: string, rawToken: string) => {
  const hookId = decodeSegment(rawHookId, HOOK_ID_PATTERN);
  const token = decodeSegment(rawToken, HOOK_TOKEN_PATTERN);
  return hookId === null || token === null ? null : { hookId, token };
};

/** The environment URL of a hook, or null unless it is exactly `/api/hooks/<hookId>/<token>` on the base origin. */
const upstreamUrl = (
  baseUrl: string,
  hook: Pick<UpstreamHook, "rawHookId" | "rawToken" | "query">,
) => {
  const segments = decodeHookSegments(hook.rawHookId, hook.rawToken);
  if (segments === null || !URL.canParse(baseUrl)) return null;
  // Re-encoded here, so every escape in the path is one this function wrote.
  const path = `/api/hooks/${encodeURIComponent(segments.hookId)}/${segments.token}`;
  const base = new URL(baseUrl);
  const target = `${base.origin}${path}${hook.query ? `?${hook.query}` : ""}`;
  if (!URL.canParse(target)) return null;
  const url = new URL(target);
  return url.origin === base.origin && url.pathname === path ? target : null;
};

class ResponseTooLarge extends Schema.TaggedError<ResponseTooLarge>()("ResponseTooLarge", {}) {}

/** Stands in for an HttpClientError, so a span records the failure reason and not the request URL. */
class UpstreamRequestFailed extends Schema.TaggedError<UpstreamRequestFailed>()(
  "UpstreamRequestFailed",
  { reason: Schema.String },
) {}

/** The hook's id or token is not a single safe path segment; nothing was sent. */
export class InvalidHookPath extends Schema.TaggedError<InvalidHookPath>()("InvalidHookPath", {}) {}

const readCapped = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    return response.stream.pipe(
      Stream.runForEach((chunk) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) return Effect.fail(new ResponseTooLarge());
        chunks.push(chunk);
        return Effect.void;
      }),
      Effect.map(() => {
        const body = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.length;
        }
        return body;
      }),
      Effect.catchIf(
        (error) => error._tag === "HttpClientError" && error.reason._tag === "EmptyBodyError",
        () => Effect.succeed(new Uint8Array(0)),
      ),
    );
  });

/**
 * Sends a webhook request through the environment's tunnel. Fails when the
 * environment cannot be reached, and succeeds with None on timeout.
 */
export const sendUpstream = Effect.fn("upstream.sendUpstream")(function* (
  baseUrl: string,
  hook: UpstreamHook,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const url = upstreamUrl(baseUrl, hook);
  if (url === null) return yield* new InvalidHookPath();
  // The environment's span joins this trace. Set by hand: the client span
  // that would propagate it is off, because it records the token in url.full.
  const parent = yield* Effect.currentSpan.pipe(Effect.option);
  const headers: Record<string, string> = {
    ...hook.headers,
    ...(Option.isSome(parent) ? HttpTraceContext.toHeaders(parent.value) : {}),
    [RELAY_DELIVERY_ID_HEADER]: hook.id,
    [RELAY_RECEIVED_AT_HEADER]: hook.receivedAt,
  };
  let request = HttpClientRequest.make(hook.method as "GET" | "POST" | "PUT" | "PATCH")(url, {
    headers,
  });
  if (HttpMethod.hasBody(request.method)) {
    request = HttpClientRequest.bodyUint8Array(request, hook.body, headers["content-type"]);
  }
  return yield* httpClient.execute(request).pipe(
    Effect.flatMap((response) =>
      readCapped(response).pipe(
        Effect.map((body): UpstreamResponse => {
          const outcome = response.headers["x-t3-hook-outcome"];
          return {
            status: response.status,
            contentType: response.headers["content-type"],
            outcome: outcome !== undefined && OUTCOME_PATTERN.test(outcome) ? outcome : undefined,
            body,
          };
        }),
      ),
    ),
    withoutRedirects,
    Effect.catchTags({
      HttpClientError: (error) =>
        Effect.fail(new UpstreamRequestFailed({ reason: error.reason._tag })),
    }),
    // The client span would record url.full, which carries the token.
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.timeoutOption(Duration.millis(RELAY_HOOK_UPSTREAM_TIMEOUT_MS)),
  );
});
