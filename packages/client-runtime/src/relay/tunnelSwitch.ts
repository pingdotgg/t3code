import { EnvironmentCloudEndpointUnavailableError } from "@t3tools/contracts/environmentHttp";
import {
  EnvironmentHttpBadRequestError,
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import { turnOffManagedRelayTunnel } from "./managedRelayState.ts";

export class ConnectTunnelError extends Schema.TaggedError<ConnectTunnelError>()(
  "ConnectTunnelError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isEnvironmentRefusal = Schema.is(
  Schema.Union([
    EnvironmentCloudEndpointUnavailableError,
    EnvironmentHttpBadRequestError,
    EnvironmentHttpConflictError,
    EnvironmentHttpForbiddenError,
    EnvironmentHttpInternalServerError,
    EnvironmentHttpUnauthorizedError,
  ]),
);

function environmentRefusal(cause: unknown): { readonly message: string } | null {
  if (isEnvironmentRefusal(cause)) return cause;
  return typeof cause === "object" && cause !== null && "cause" in cause
    ? environmentRefusal(cause.cause)
    : null;
}

// The machine waits on Cloudflare, and its first tunnel may download cloudflared.
const TURN_ON_TIMEOUT_MS = 120_000;

/** Asks the machine itself, so this device must be connected to it. */
const turnOnEnvironmentTunnel = Effect.fn("clientRuntime.relay.turnOnEnvironmentTunnel")(function* (
  environmentId: EnvironmentId,
) {
  const environments = yield* EnvironmentRegistry.EnvironmentRegistry;
  return yield* environments
    .run(
      environmentId,
      executeConnectedEnvironmentHttpRequest({
        group: "connect",
        method: "POST",
        url: (urls) => urls.tunnel(),
        timeoutMs: TURN_ON_TIMEOUT_MS,
        request: ({ client, headers }) => client.tunnel({ headers, payload: { enabled: true } }),
      }),
    )
    .pipe(
      Effect.mapError((cause) => {
        const refusal = environmentRefusal(cause);
        return new ConnectTunnelError({
          ...translatableMessage(
            refusal === null
              ? msg("Could not turn on the tunnel.")
              : msg`Could not turn on the tunnel: ${{ detail: refusal.message }}`,
          ),
          cause,
        });
      }),
    );
});

export interface ConnectTunnelSwitchInput {
  readonly accountId: string;
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
  /** A machine whose tunnel is turned off first, to make room for this one. */
  readonly insteadOf?: EnvironmentId;
}

export type ConnectTunnelSwitchResult =
  | { readonly _tag: "Switched" }
  /** Nothing changed. The user picks a machine to pass as `insteadOf`. */
  | { readonly _tag: "LimitReached"; readonly limit: number };

export const switchConnectTunnel = Effect.fn("clientRuntime.relay.switchConnectTunnel")(function* (
  registry: AtomRegistry.AtomRegistry,
  input: ConnectTunnelSwitchInput,
): Effect.fn.Return<
  ConnectTunnelSwitchResult,
  ConnectTunnelError | Effect.Error<ReturnType<typeof turnOffManagedRelayTunnel>>,
  | Effect.Services<ReturnType<typeof turnOnEnvironmentTunnel>>
  | Effect.Services<ReturnType<typeof turnOffManagedRelayTunnel>>
> {
  const turnOff = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    if (yield* turnOffManagedRelayTunnel(registry, { accountId: input.accountId, environmentId })) {
      return;
    }
    return yield* new ConnectTunnelError(
      translatableMessage(
        msg(
          "Update T3 Code on that machine first. Its version only accepts devices through a tunnel.",
        ),
      ),
    );
  });
  if (!input.enabled) {
    yield* turnOff(input.environmentId);
    return { _tag: "Switched" };
  }
  if (input.insteadOf !== undefined) yield* turnOff(input.insteadOf);
  const { tunnelLimitReached } = yield* turnOnEnvironmentTunnel(input.environmentId);
  return tunnelLimitReached === undefined
    ? { _tag: "Switched" }
    : { _tag: "LimitReached", limit: tunnelLimitReached };
});
