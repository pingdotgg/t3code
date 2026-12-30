import {
  CabriCodeAuthError,
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";

import { requestHeaders } from "../auth/audit.ts";
import * as CloudDb from "../db.ts";
import * as ChatOps from "../issues/ChatOps.ts";
import { answerRateLimit } from "./cloudApi.ts";

const refusal =
  <S extends Schema.ConstraintCodec<unknown, unknown>>(schema: S, status: number) =>
  (error: S["Type"]) =>
    Effect.succeed(
      HttpServerResponse.jsonUnsafe(Schema.encodeUnknownSync(schema)(error), { status }),
    );

/**
 * Not in `CabriCodeCloudApi`, which would parse the body: a signature is over the bytes that were
 * sent.
 */
export const layer = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const chatOps = yield* ChatOps.ChatOps;
    yield* router.add(
      "POST",
      "/v1/integrations/chatops/:endpointId",
      Effect.gen(function* () {
        const { endpointId = "" } = yield* HttpRouter.params;
        const request = yield* HttpServerRequest.HttpServerRequest;
        const headers = yield* requestHeaders;
        const body = new Uint8Array(yield* request.arrayBuffer);
        return yield* chatOps.receive({ endpointId, headers: headers!, body }).pipe(
          Effect.map((reply) =>
            HttpServerResponse.jsonUnsafe(reply.body, {
              status: reply.status,
              headers: { "cache-control": "no-store" },
            }),
          ),
          answerRateLimit,
          Effect.catchTags({
            CabriCodeAuthError: refusal(CabriCodeAuthError, 401),
            CabriCodeForbiddenError: refusal(CabriCodeForbiddenError, 403),
            CabriCodeNotFoundError: refusal(CabriCodeNotFoundError, 404),
            CabriCodeConflictError: refusal(CabriCodeConflictError, 409),
            CabriCodeValidationError: refusal(CabriCodeValidationError, 400),
          }),
          CloudDb.dieOnDatabaseError,
        );
      }),
    );
  }),
);
