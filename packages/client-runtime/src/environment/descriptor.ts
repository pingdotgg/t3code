import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { environmentEndpointUrl } from "./endpoint.ts";
import {
  executeEnvironmentHttpRequest,
  hedgeIdempotentRequest,
  makeEnvironmentHttpApiGroupClient,
} from "../rpc/http.ts";

const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 10_000;

export const fetchRemoteEnvironmentDescriptor = Effect.fn(
  "clientRuntime.environment.fetchRemoteEnvironmentDescriptor",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly timeoutMs?: number;
  readonly hedge?: boolean;
}) {
  const client = yield* makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "metadata");
  const request = client.descriptor();
  // Chrome holds an identical GET behind the first in its HTTP cache, so the hedge has to skip it.
  // Only the hedge: "no-store" also costs a CORS preflight on every read.
  const requestInit = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
  const hedge = request.pipe(
    Effect.provideService(FetchHttpClient.RequestInit, {
      ...Option.getOrUndefined(requestInit),
      cache: "no-store",
    }),
  );
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(input.httpBaseUrl, "/.well-known/t3/environment"),
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    input.hedge === false ? request : hedgeIdempotentRequest(request, hedge),
  );
});
