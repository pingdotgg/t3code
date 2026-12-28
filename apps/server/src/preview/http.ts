import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../auth/http.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import * as ThreadBrowser from "./ThreadBrowser.ts";

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "preview",
  Effect.fnUntraced(function* (handlers) {
    const threadBrowser = yield* ThreadBrowser.ThreadBrowser;
    return handlers.handle(
      "open",
      Effect.fn("environment.preview.open")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.identifier);
        yield* requireEnvironmentScope(AuthPreviewOperateScope);
        return yield* threadBrowser.open(args.payload).pipe(
          Effect.map((target) => ({ target })),
          traceLocalHandlerWork,
          Effect.catch((cause) => failEnvironmentInternal("preview_open_failed", cause)),
        );
      }),
    );
  }),
);
