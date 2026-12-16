import {
  AuthEnvironmentMaintainScope,
  type WorkUpdateFeedProblem,
  WORK_UPDATE_TOKEN_ROUTE,
  WorkUpdateTokenRequest,
  WorkUpdateTokenResult,
} from "@t3tools/contracts";
import type { SignedHttpError } from "@t3tools/extension-api";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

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

/** The feed must be https (http only on this machine, for development) and a directory URL. */
const isUsableFeedUrl = (value: string) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return (
    (url.protocol === "https:" || (url.protocol === "http:" && local)) &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    url.pathname.endsWith("/")
  );
};

const refused = (
  problem: Exclude<WorkUpdateFeedProblem, "not-published">,
  detail: string,
): WorkUpdateTokenResult => ({ _tag: "Refused", problem, detail });

const fromSignedHttpError = (error: SignedHttpError): WorkUpdateTokenResult => {
  switch (error.reason) {
    case "not-configured":
    case "sign-in-required":
      return refused("not-connected", error.code ?? error.reason);
    // Work auth refusals carry their code in the problem's `title`, which this client does not
    // read; a 401 already arrives as sign-in-required.
    case "refused":
      if (error.code === "WORK_UPDATES_DISABLED") return refused("disabled", error.code);
      if (error.status === 429) return refused("error", "TruSphere is limiting update checks.");
      return refused("error", error.code ?? `HTTP ${error.status ?? "error"}`);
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
    readonly issue: (request: WorkUpdateTokenRequest) => Effect.Effect<WorkUpdateTokenResult>;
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
        Effect.map(({ data }): WorkUpdateTokenResult =>
          isUsableFeedUrl(data.feedUrl)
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

const handle = Effect.fn("WorkUpdateToken.handleRequest")(function* (
  tokens: WorkUpdateToken["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  if (!session.value.scopes.includes(AuthEnvironmentMaintainScope)) {
    return refusal(403, "scope_required");
  }
  const body = yield* request.json.pipe(Effect.flatMap(decodeRequest), Effect.option);
  if (Option.isNone(body)) return refusal(400, "invalid_request");
  const result = yield* tokens.issue(body.value);
  return HttpServerResponse.jsonUnsafe(encodeResult(result), { headers: NO_STORE });
});

/**
 * For the desktop app's main process only: it has no browser origin, and its session holds
 * `environment:maintain`, as installing an app update is maintenance of this machine.
 */
export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const tokens = yield* WorkUpdateToken;
    return HttpRouter.add("POST", WORK_UPDATE_TOKEN_ROUTE, handle(tokens));
  }),
);
