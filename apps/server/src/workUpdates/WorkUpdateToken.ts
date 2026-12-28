import { AuthEnvironmentMaintainScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  type WorkUpdateFeedProblem,
  WORK_UPDATE_TOKEN_ROUTE,
  WorkUpdateTokenRequest,
  WorkUpdateTokenResult,
} from "@t3tools/contracts/workUpdates";
import type { SignedHttpError } from "@t3tools/extension-api";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";

/** TruSphere's route that issues a Work channel feed token to a bound, allowed person. */
const TRUSPHERE_WORK_UPDATE_TOKEN_PATH = "/api/v1/trucode/updates/token";

const TruSphereGrant = Schema.Struct({
  success: Schema.Literal(true),
  data: Schema.Struct({
    feedUrl: Schema.String,
    token: Schema.String.check(Schema.isMinLength(1)),
    expiresIn: Schema.Number.check(Schema.isGreaterThan(0)),
  }),
});

/**
 * The feed must be https (http only on this machine, for development), a directory URL, and on the
 * TruSphere that issued the grant: the token is a bearer credential and goes nowhere else.
 */
const isUsableFeedUrl = (value: string, issuer: string) => {
  if (!URL.canParse(value) || !URL.canParse(issuer)) return false;
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return (
    (url.protocol === "https:" || (url.protocol === "http:" && local)) &&
    url.origin === new URL(issuer).origin &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    url.pathname.endsWith("/")
  );
};

/**
 * A token answer with the HTTP status of TruSphere's refusal, when there was one: the add-on loader
 * tells a refused person (403), a stale credential (401) and an outage apart by it.
 */
export type WorkUpdateTokenOutcome =
  | Extract<WorkUpdateTokenResult, { readonly _tag: "Granted" }>
  | (Extract<WorkUpdateTokenResult, { readonly _tag: "Refused" }> & {
      readonly status?: number;
    });

const refused = (
  problem: Exclude<WorkUpdateFeedProblem, "not-published">,
  detail: string,
  status?: number,
): WorkUpdateTokenOutcome => ({
  _tag: "Refused",
  problem,
  detail,
  ...(status === undefined ? {} : { status }),
});

const fromSignedHttpError = (error: SignedHttpError): WorkUpdateTokenOutcome => {
  switch (error.reason) {
    case "not-configured":
      return refused("not-connected", error.code ?? error.reason);
    case "sign-in-required":
      return refused("not-connected", error.code ?? error.reason, error.status);
    // Work auth refusals carry their code in the problem's `title`, which this client does not
    // read; a 401 already arrives as sign-in-required.
    case "refused":
      if (error.status === 403) return refused("disabled", error.code ?? "HTTP 403", 403);
      if (error.status === 429) {
        return refused("error", "TruSphere is limiting update checks.", 429);
      }
      return refused("error", error.code ?? `HTTP ${error.status ?? "error"}`, error.status);
    case "unreachable":
      return refused("error", "TruSphere could not be reached.");
    case "invalid-response":
      return refused("error", "TruSphere's answer did not have the expected shape.");
  }
};

export class WorkUpdateToken extends Context.Service<
  WorkUpdateToken,
  {
    /** A feed token for the Work channel; every failure is an answer, never an error. */
    readonly issue: (request: WorkUpdateTokenRequest) => Effect.Effect<WorkUpdateTokenOutcome>;
  }
>()("t3/workUpdates/WorkUpdateToken") {}

const make = Effect.gen(function* () {
  const http = yield* SignedHttpClient.SignedHttpClient;
  const issue = Effect.fn("WorkUpdateToken.issue")(function* (request: WorkUpdateTokenRequest) {
    const result = yield* http
      .json(
        {
          method: "POST",
          path: TRUSPHERE_WORK_UPDATE_TOKEN_PATH,
          json: { channel: "work", ...request },
          label: "work-updates",
        },
        TruSphereGrant,
      )
      .pipe(
        Effect.zipWith(http.baseUrl, ({ data }, issuer): WorkUpdateTokenOutcome =>
          Option.isSome(issuer) && isUsableFeedUrl(data.feedUrl, issuer.value)
            ? { _tag: "Granted", ...data }
            : refused("error", "TruSphere returned an unusable feed URL."),
        ),
        Effect.catchTags({
          SignedHttpError: (error) => Effect.succeed(fromSignedHttpError(error)),
        }),
      );
    // Never the token: only the outcome.
    yield* Effect.logInfo("work update feed token", {
      outcome: result._tag === "Granted" ? "granted" : result.problem,
      ...(result._tag === "Refused" ? { detail: result.detail } : {}),
      platform: request.platform,
      arch: request.arch,
      currentVersion: request.currentVersion,
    });
    return result;
  });
  return WorkUpdateToken.of({ issue });
});

export const layer = Layer.effect(WorkUpdateToken, make);

const NO_STORE = { "cache-control": "no-store" };
const encodeResult = Schema.encodeSync(WorkUpdateTokenResult);
const decodeRequest = Schema.decodeUnknownEffect(WorkUpdateTokenRequest);

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

/**
 * The token reaches the private Work channel as the server's bound person, so only an owner-level
 * session gets one, as for the add-on's RPCs and files: installing an update is maintenance of
 * this machine, and the add-on is the owner's.
 */
const REQUIRED_SCOPES = [AuthEnvironmentMaintainScope, AuthSettingsWriteScope] as const;

const handle = Effect.fn("WorkUpdateToken.handleRequest")(function* (
  tokens: WorkUpdateToken["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  if (!REQUIRED_SCOPES.every((scope) => session.value.scopes.includes(scope))) {
    return refusal(403, "scope_required");
  }
  const body = yield* request.json.pipe(Effect.flatMap(decodeRequest), Effect.option);
  if (Option.isNone(body)) return refusal(400, "invalid_request");
  const outcome = yield* tokens.issue(body.value);
  const result: WorkUpdateTokenResult =
    outcome._tag === "Granted"
      ? outcome
      : { _tag: "Refused", problem: outcome.problem, detail: outcome.detail };
  return HttpServerResponse.jsonUnsafe(encodeResult(result), { headers: NO_STORE });
});

/**
 * For the desktop app's main process only: it has no browser origin, and its desktop-bootstrap
 * session holds the owner's scopes. The add-on loader asks TruSphere itself, never through here.
 */
export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const tokens = yield* WorkUpdateToken;
    return HttpRouter.add("POST", WORK_UPDATE_TOKEN_ROUTE, handle(tokens));
  }),
);
