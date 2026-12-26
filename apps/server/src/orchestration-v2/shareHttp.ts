import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi, EnvironmentShareBodyLimit } from "@t3tools/contracts/environmentHttp";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import * as ShareSendService from "./ShareSendService.ts";

// Allow inline screenshots and files from the native iOS Share Extension.
const MAX_SHARE_SEND_BODY_BYTES = 20 * 1024 * 1024;

const bodyLimit = Layer.succeed(EnvironmentShareBodyLimit, (effect) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (Number(request.headers["content-length"]) > MAX_SHARE_SEND_BODY_BYTES) {
      return yield* failEnvironmentInvalidRequest("share_payload_too_large");
    }
    return yield* effect.pipe(
      Effect.provideService(
        HttpServerRequest.MaxBodySize,
        ByteSize.bytes(MAX_SHARE_SEND_BODY_BYTES),
      ),
    );
  }),
);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "share",
  Effect.fnUntraced(function* (handlers) {
    const shareSend = yield* ShareSendService.ShareSendService;
    return handlers.handle(
      "send",
      Effect.fn("environment.share.send")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.name);
        yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
        return yield* shareSend.send(args.payload).pipe(
          traceLocalHandlerWork,
          Effect.catchTags({
            ShareSendValidationError: () => failEnvironmentInvalidRequest("invalid_command"),
            ShareSendTargetNotFoundError: (error) =>
              failEnvironmentNotFound(
                error.target === "project" ? "project_not_found" : "thread_not_found",
              ),
            ShareSendInternalError: (error) =>
              failEnvironmentInternal("share_send_failed", error, error.detail),
          }),
        );
      }),
    );
  }),
).pipe(Layer.provide(bodyLimit));
