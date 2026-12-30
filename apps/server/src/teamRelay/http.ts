import {
  EnvironmentHttpBadRequestError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as TailscaleIdentityAuth from "../auth/TailscaleIdentityAuth.ts";
import { signedRequestUrl } from "../requestUrl.ts";
import * as TeamRelay from "./TeamRelay.ts";
import * as TeamRelayConnect from "./TeamRelayConnect.ts";

/** An ID token and a state fit many times over; anything larger isn't TruSphere's form. */
export const MAX_FORM_BYTES = 16 * 1024;

const PAGE_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
};

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

const page = (status: number, title: string, detail: string) =>
  HttpServerResponse.text(
    `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>T3 Code</title><style>body{font-family:system-ui;display:grid;place-items:center;min-height:90vh;margin:0}main{max-width:360px;padding:32px}h1{font-size:24px}p{line-height:1.6;opacity:.7}</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></main></body></html>`,
    { status, contentType: "text/html; charset=utf-8", headers: PAGE_HEADERS },
  );

const NOT_FINISHED = "Sign-in didn’t finish";
const NOT_FINISHED_FOR = {
  relay: "Ping sign-in didn’t finish",
  trusphere: "TruSphere connection didn’t finish",
} as const;

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
);

const internalError = (error: { readonly message: string }) =>
  Effect.logError(error.message, { cause: error }).pipe(
    Effect.andThen(Effect.fail(new EnvironmentHttpInternalServerError({ message: error.message }))),
  );
const forbidden = (error: { readonly message: string }) =>
  Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message }));

const connectHttpErrors = <A, R>(
  effect: Effect.Effect<A, TeamRelayConnect.TeamRelayConnectError, R>,
) =>
  effect.pipe(
    Effect.catchTags({
      TeamRelayConnectSignatureError: (error) =>
        Effect.logInfo("Refused a Team Relay connect signature", { reason: error.reason }).pipe(
          Effect.andThen(
            Effect.fail(new EnvironmentHttpUnauthorizedError({ message: error.message })),
          ),
        ),
      TeamRelayConnectRequestError: (error) =>
        Effect.fail(new EnvironmentHttpBadRequestError({ message: error.message })),
      TeamRelayConnectRefusedError: forbidden,
      ManagedPolicyRefusedError: forbidden,
      TeamRelayConnectInternalError: internalError,
    }),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, internalError),
  );

const tailscaleHttpErrors = <A, R>(
  effect: Effect.Effect<A, TailscaleIdentityAuth.TailscaleIdentityError, R>,
) =>
  effect.pipe(
    Effect.catchTags({
      TailscaleIdentityRequestError: (error) =>
        Effect.fail(new EnvironmentHttpBadRequestError({ message: error.message })),
      TailscaleIdentityRefusedError: forbidden,
      ManagedPolicyRefusedError: forbidden,
      TailscaleIdentityInternalError: internalError,
    }),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, internalError),
  );

const peerRemoteAddress = (source: unknown): string | undefined => {
  if (!source || typeof source !== "object") return undefined;
  const candidate = source as {
    readonly remoteAddress?: string | null;
    readonly socket?: { readonly remoteAddress?: string | null };
  };
  return candidate.socket?.remoteAddress ?? candidate.remoteAddress ?? undefined;
};

/**
 * Where TruSphere's page posts the Google ID token (team-relay docs/auth.md). It carries no T3
 * credential; the service accepts only the one-use state of a sign-in this server started.
 */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "teamRelay",
  Effect.fnUntraced(function* (handlers) {
    const teamRelay = yield* TeamRelay.TeamRelay;
    const teamRelayConnect = yield* TeamRelayConnect.TeamRelayConnect;
    const tailscaleIdentity = yield* Effect.serviceOption(
      TailscaleIdentityAuth.TailscaleIdentityAuth,
    );
    return handlers
      .handleRaw("connect", ({ request }) =>
        Effect.gen(function* () {
          yield* noStore;
          const url = signedRequestUrl(request);
          const body = yield* request.arrayBuffer.pipe(
            Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_FORM_BYTES)),
            Effect.option,
          );
          if (Option.isNone(url) || Option.isNone(body))
            return yield* new EnvironmentHttpBadRequestError({
              message: "The connect request was not understood.",
            });
          return yield* teamRelayConnect
            .connect({
              authorization: request.headers.authorization,
              url: url.value.href,
              method: request.method,
              body: new Uint8Array(body.value),
            })
            .pipe(connectHttpErrors);
        }),
      )
      .handleRaw("tailscaleConnect", ({ request }) =>
        Effect.gen(function* () {
          yield* noStore;
          if (Option.isNone(tailscaleIdentity)) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "Direct Tailscale sign-in is turned off on this server.",
            });
          }
          const body = yield* request.arrayBuffer.pipe(
            Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_FORM_BYTES)),
            Effect.option,
          );
          if (Option.isNone(body)) {
            return yield* new EnvironmentHttpBadRequestError({
              message: "The Tailscale sign-in request was not understood.",
            });
          }
          return yield* tailscaleIdentity.value
            .connect({
              remoteAddress: peerRemoteAddress(request.source),
              headers: request.headers,
              body: new Uint8Array(body.value),
            })
            .pipe(tailscaleHttpErrors);
        }),
      )
      .handleRaw(
        "truSphereReturn",
        Effect.fn("environment.teamRelay.truSphereReturn")(function* ({ request }) {
          const contentType = (request.headers["content-type"] ?? "").split(";")[0]?.trim();
          if (contentType !== "application/x-www-form-urlencoded")
            return page(415, NOT_FINISHED, "TruSphere’s answer wasn’t a form.");
          const contentLength = Number(request.headers["content-length"] ?? "0");
          const tooLarge = page(413, NOT_FINISHED, "TruSphere’s answer was too large.");
          if (!Number.isFinite(contentLength) || contentLength > MAX_FORM_BYTES) return tooLarge;
          // Chunked requests carry no content-length, so the reader itself is capped.
          const body = yield* request.text.pipe(
            Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_FORM_BYTES)),
            Effect.option,
          );
          if (body._tag === "None" || body.value.length > MAX_FORM_BYTES) return tooLarge;
          const form = new URLSearchParams(body.value);
          const state = form.get("state");
          if (!state)
            return page(400, NOT_FINISHED, "TruSphere didn’t say which sign-in this was.");
          const idToken = form.get("idToken");
          const error = form.get("error");
          // Read before finishing, which uses the sign-in up.
          const kind = yield* teamRelay.truSphereSignInKind(state);
          const outcome = yield* teamRelay
            .finishTruSphereSignIn({
              state,
              ...(idToken !== null ? { idToken } : {}),
              ...(error !== null ? { error } : {}),
            })
            .pipe(Effect.result);
          if (outcome._tag === "Success")
            return page(
              200,
              outcome.success === "trusphere" ? "Connected to TruSphere" : "Signed in to Ping",
              "You can close this tab and return to T3 Code.",
            );
          const refused = ["refused", "disabled", "not-configured"].includes(
            outcome.failure.reason,
          );
          return page(
            refused ? 400 : 503,
            kind === null ? NOT_FINISHED : NOT_FINISHED_FOR[kind],
            outcome.failure.detail,
          );
        }),
      );
  }),
);
