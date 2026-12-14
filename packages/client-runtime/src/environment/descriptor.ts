import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";

import { environmentEndpointUrl } from "./endpoint.ts";
import {
  executeEnvironmentHttpRequest,
  hedgeIdempotentRequest,
  makeEnvironmentHttpApiGroupClient,
} from "../rpc/http.ts";

const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 10_000;

const readRemoteEnvironmentDescriptor = (input: {
  readonly httpBaseUrl: string;
  readonly timeoutMs?: number;
}) =>
  Effect.flatMap(makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "metadata"), (client) =>
    executeEnvironmentHttpRequest(
      environmentEndpointUrl(input.httpBaseUrl, "/.well-known/t3/environment"),
      input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
      hedgeIdempotentRequest(client.descriptor()),
    ),
  );

export const fetchRemoteEnvironmentDescriptor = Effect.fn(
  "clientRuntime.environment.fetchRemoteEnvironmentDescriptor",
)(readRemoteEnvironmentDescriptor);

/** Best-effort route probe: an unreachable route is an expected `None`, not a span failure. */
export const probeRemoteEnvironmentDescriptor = (input: {
  readonly httpBaseUrl: string;
  readonly timeoutMs?: number;
}) =>
  readRemoteEnvironmentDescriptor(input).pipe(
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.option,
  );
