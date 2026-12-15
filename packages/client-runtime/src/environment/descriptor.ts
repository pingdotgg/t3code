import * as Effect from "effect/Effect";

import { environmentEndpointUrl } from "./endpoint.ts";
import { isNearbyAddress } from "../connection/routes.ts";
import {
  executeEnvironmentHttpRequest,
  hedgeIdempotentRequest,
  makeEnvironmentHttpApiGroupClient,
} from "../rpc/http.ts";

const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 10_000;
// A loopback or LAN host answers well inside this, so a dead one frees its attempt sooner.
const NEARBY_REQUEST_TIMEOUT_MS = 3_000;

/** Deadline for a direct host's first answer: its descriptor, or the socket open that skips it. */
export const directDescriptorTimeoutMs = (httpBaseUrl: string) =>
  isNearbyAddress(httpBaseUrl) ? NEARBY_REQUEST_TIMEOUT_MS : DEFAULT_REMOTE_REQUEST_TIMEOUT_MS;

export const fetchRemoteEnvironmentDescriptor = Effect.fn(
  "clientRuntime.environment.fetchRemoteEnvironmentDescriptor",
)(function* (input: { readonly httpBaseUrl: string; readonly timeoutMs?: number }) {
  const client = yield* makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "metadata");
  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(input.httpBaseUrl, "/.well-known/t3/environment"),
    input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
    hedgeIdempotentRequest(client.descriptor()),
  );
});
