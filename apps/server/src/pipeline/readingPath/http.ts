import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { ReadingPathUnavailable } from "@t3tools/contracts/pipelineReadingPath";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../../auth/http.ts";
import * as ReadingPath from "./service.ts";

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
);

const handle = Effect.fn("readingPath.handle")(function* <A>(
  endpoint: string,
  request: Effect.Effect<A, ReadingPath.ReadingPathFailure>,
  write = false,
) {
  yield* annotateEnvironmentRequest(endpoint);
  yield* requireEnvironmentScope(AuthFilesystemReadScope);
  if (write) yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
  yield* noStore;
  return yield* request.pipe(
    Effect.catchTags({
      SqlError: (cause) => failEnvironmentInternal("internal_error", cause),
      SchemaError: (cause) => failEnvironmentInternal("internal_error", cause),
      ReadingPathSourceError: ({ code }) => Effect.fail(new ReadingPathUnavailable({ code })),
    }),
  );
});

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "pipelineReadingPath",
  Effect.fnUntraced(function* (handlers) {
    const service = yield* ReadingPath.ReadingPathService;
    return handlers
      .handle("workspace", ({ endpoint, payload }) =>
        handle(endpoint.identifier, service.workspace(payload)),
      )
      .handle("document", ({ endpoint, payload }) =>
        handle(endpoint.identifier, service.document(payload)),
      )
      .handle("inspect", ({ endpoint, payload }) =>
        handle(endpoint.identifier, service.inspect(payload)),
      )
      .handle("search", ({ endpoint, payload }) =>
        handle(endpoint.identifier, service.search(payload)),
      )
      .handle("targets", ({ endpoint, query }) =>
        handle(endpoint.identifier, service.targets(query)),
      )
      .handle("load", ({ endpoint, payload }) => handle(endpoint.identifier, service.load(payload)))
      .handle("refresh", ({ endpoint, payload }) =>
        handle(endpoint.identifier, service.refresh(payload), true),
      )
      .handle("markRead", ({ endpoint, payload }) =>
        handle(endpoint.identifier, service.markRead(payload), true),
      )
      .handle("file", ({ endpoint, query }) =>
        handle(endpoint.identifier, service.fileRows(query)),
      );
  }),
);
