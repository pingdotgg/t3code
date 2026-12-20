import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { HttpClient } from "effect/http";

import { environmentEndpointUrl } from "./endpoint.ts";
import {
  executeEnvironmentHttpRequest,
  hedgeIdempotentRequest,
  makeEnvironmentHttpApiGroupClient,
} from "../rpc/http.ts";

const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 10_000;
// Cold SSH bridge wakeups on Host A may need to open an SSH tunnel and start remote T3.
const BRIDGED_REMOTE_REQUEST_TIMEOUT_MS = 45_000;
const MIN_HEDGE_TIMEOUT_MS = 3_000;

const readRemoteEnvironmentDescriptor = (input: {
  readonly httpBaseUrl: string;
  readonly timeoutMs?: number;
  readonly hedge?: boolean;
}) => {
  const isBridged = input.httpBaseUrl.includes("/api/ssh-bridge/");
  const timeoutMs =
    input.timeoutMs ??
    (isBridged ? BRIDGED_REMOTE_REQUEST_TIMEOUT_MS : DEFAULT_REMOTE_REQUEST_TIMEOUT_MS);
  const hedge = input.hedge ?? !isBridged;
  return Effect.flatMap(
    makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "metadata"),
    (client) => {
      const request =
        hedge === false || timeoutMs <= MIN_HEDGE_TIMEOUT_MS
          ? client.descriptor()
          : hedgeIdempotentRequest(client.descriptor());
      return executeEnvironmentHttpRequest(
        environmentEndpointUrl(input.httpBaseUrl, "/.well-known/t3/environment"),
        timeoutMs,
        request,
      );
    },
  );
};

export const fetchRemoteEnvironmentDescriptor = Effect.fn(
  "clientRuntime.environment.fetchRemoteEnvironmentDescriptor",
)(readRemoteEnvironmentDescriptor);

/** Best-effort route probe: an unreachable route is an expected `None`, not a span failure. */
// Untraced: ConnectionDriver.checkRoute owns the route-probe span.
export const probeRemoteEnvironmentDescriptor = Effect.fnUntraced(function* (input: {
  readonly httpBaseUrl: string;
  readonly timeoutMs?: number;
}) {
  const timeoutMs = input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS;
  // Detach the probe fiber so a stalled fetch teardown cannot pin ConnectionDriver.checkRoute
  // open past timeoutMs while interruption is still requested in the background.
  const fiber = yield* readRemoteEnvironmentDescriptor({
    ...input,
    timeoutMs,
    hedge: false,
  }).pipe(
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.option,
    Effect.forkDetach({ startImmediately: true }),
  );
  return yield* Fiber.join(fiber).pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.map(Option.flatten),
    Effect.onExit((exit) =>
      Exit.isSuccess(exit) && Option.isSome(exit.value)
        ? Effect.void
        : Effect.forkDetach(Fiber.interrupt(fiber)).pipe(Effect.asVoid),
    ),
  );
});
