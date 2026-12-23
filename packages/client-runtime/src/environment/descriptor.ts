import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";

import { environmentEndpointUrl } from "./endpoint.ts";
import { executeEnvironmentHttpRequest, hedgeIdempotentRequest } from "../rpc/http.ts";

const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 10_000;

let cachedDecodeDescriptor:
  | ReturnType<
      typeof Schema.decodeUnknownEffect<
        ReturnType<typeof Schema.toCodecJson<typeof ExecutionEnvironmentDescriptor>>
      >
    >
  | undefined;

const decodeDescriptor = (input: unknown) =>
  (cachedDecodeDescriptor ??= Schema.decodeUnknownEffect(
    Schema.toCodecJson(ExecutionEnvironmentDescriptor),
  ))(input);

// Direct GET avoids pulling the full EnvironmentHttpApi schema and HttpApiClient reflection during cold start.
export const fetchRemoteEnvironmentDescriptor = Effect.fn(
  "clientRuntime.environment.fetchRemoteEnvironmentDescriptor",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly timeoutMs?: number;
  readonly hedge?: boolean;
}) {
  const url = environmentEndpointUrl(input.httpBaseUrl, "/.well-known/t3/environment");
  const request = HttpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatus((status) => status === 200)),
    Effect.flatMap((response) => response.json),
    Effect.flatMap(decodeDescriptor),
  );
  return yield* executeEnvironmentHttpRequest(
    url,
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    input.hedge === false ? request : hedgeIdempotentRequest(request),
  );
});
