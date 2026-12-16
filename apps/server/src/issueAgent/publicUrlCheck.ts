// oxlint-disable-next-line effecttsgo/node-builtin-import -- The ping proof is an HMAC of the nonce.
import * as NodeCrypto from "node:crypto";
import { normalizePublicUrl } from "@t3tools/shared/publicUrl";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

const PING_TIMEOUT = "10 seconds";
/** A ping answer is a few dozen bytes; whatever sends more is not this server. */
const PING_MAX_BYTES = 4_096;

const PingBody = Schema.Struct({ proof: Schema.String });
const decodePing = Schema.decodeUnknownOption(Schema.fromJsonString(PingBody));

// Per process: another J4 server behind the same tunnel cannot answer for this one.
const PING_KEY = NodeCrypto.randomBytes(32);

/** What this server answers to a self-test nonce. */
export const pingProof = (nonce: string) =>
  NodeCrypto.createHmac("sha256", PING_KEY).update(nonce).digest("hex");

export type PublicUrlFailure = "invalid" | "dns" | "tls" | "timeout" | "unreachable" | "other-host";

const describeError = (error: unknown): string => {
  const parts: Array<string> = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === "object") {
      if ("message" in current) parts.push(String(current.message));
      current = "cause" in current ? current.cause : undefined;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join(" ").toLowerCase();
};

const classifyFailure = (error: unknown): PublicUrlFailure => {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    if (error._tag === "TimeoutError") return "timeout";
  }
  const text = describeError(error);
  if (/enotfound|eai_again|getaddrinfo|dns/u.test(text)) return "dns";
  if (/cert|tls|ssl|self.signed|unable to verify/u.test(text)) return "tls";
  if (/timeout|timed out/u.test(text)) return "timeout";
  return "unreachable";
};

const failureMessage = (failure: PublicUrlFailure) => {
  switch (failure) {
    case "invalid":
      return "That is not a usable URL.";
    case "dns":
      return "The name does not resolve. Check the spelling and your DNS record.";
    case "tls":
      return "The TLS certificate was refused. Use a certificate from a public authority.";
    case "timeout":
      return "The host did not answer in time. Check the tunnel or port forwarding.";
    case "unreachable":
      return "The host could not be reached. Check that the tunnel or port forwarding is up.";
    case "other-host":
      return "Something answered, but it is not this server. Check where the URL points.";
  }
};

export interface PublicUrlProbe {
  readonly url: string;
  readonly ok: boolean;
  readonly failure: PublicUrlFailure | null;
  readonly message: string | null;
  readonly warning: string | null;
  readonly latencyMs: number | null;
  /** When the probe started. */
  readonly startedAtMs: number;
}

/**
 * Asks the public address of this server for the ping route and checks that this process
 * answered. `ping.path` is the route the agent serves; its handler answers with `pingProof`.
 * Only the address passed in is fetched, never one a client names.
 */
export const probePublicUrl = Effect.fn("IssueAgent.probePublicUrl")(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly target: string;
  readonly pingPath: string;
  /** Shown when the address is plain http, e.g. "http is not encrypted. Linear may refuse it." */
  readonly insecureWarning: string;
}) {
  const startedAtMs = yield* Clock.currentTimeMillis;
  const normalized = normalizePublicUrl(input.target);
  if (!normalized.ok) {
    return {
      url: input.target,
      ok: false,
      failure: "invalid",
      message: normalized.reason,
      warning: null,
      latencyMs: null,
      startedAtMs,
    } satisfies PublicUrlProbe;
  }
  const warning = normalized.insecure ? input.insecureWarning : null;
  const nonce = NodeCrypto.randomBytes(12).toString("hex");
  const response = yield* HttpClientRequest.get(`${normalized.url}${input.pingPath}`).pipe(
    HttpClientRequest.setUrlParam("nonce", nonce),
    input.httpClient.execute,
    Effect.flatMap((res) => {
      // A redirect (not followed) or an error page is something other than this server.
      if (res.status !== 200) return Effect.succeed(null);
      let size = 0;
      return res.stream.pipe(
        Stream.takeUntil((chunk) => (size += chunk.length) > PING_MAX_BYTES),
        Stream.runCollect,
        Effect.map((chunks) =>
          size > PING_MAX_BYTES ? null : Buffer.concat(Array.from(chunks)).toString("utf8"),
        ),
        Effect.orElseSucceed(() => null),
      );
    }),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.timeout(PING_TIMEOUT),
    Effect.result,
  );
  const latencyMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAtMs);
  const failed = (failure: PublicUrlFailure, latency: number | null): PublicUrlProbe => ({
    url: normalized.url,
    ok: false,
    failure,
    message: failureMessage(failure),
    warning,
    latencyMs: latency,
    startedAtMs,
  });
  if (response._tag === "Failure") return failed(classifyFailure(response.failure), null);
  if (
    response.success !== null &&
    Option.exists(decodePing(response.success), (body) => body.proof === pingProof(nonce))
  ) {
    return {
      url: normalized.url,
      ok: true,
      failure: null,
      message: null,
      warning,
      latencyMs,
      startedAtMs,
    } satisfies PublicUrlProbe;
  }
  return failed("other-host", latencyMs);
});
