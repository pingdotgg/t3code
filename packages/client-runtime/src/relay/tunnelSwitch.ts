import { EnvironmentCloudEndpointUnavailableError } from "@t3tools/contracts/environmentHttp";
import {
  EnvironmentHttpBadRequestError,
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
  EnvironmentScopeRequiredError,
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

const EnvironmentRefusal = Schema.Union([
  EnvironmentCloudEndpointUnavailableError,
  EnvironmentHttpBadRequestError,
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
  EnvironmentScopeRequiredError,
]);
const isEnvironmentRefusal = Schema.is(EnvironmentRefusal);

function environmentRefusal(cause: unknown): typeof EnvironmentRefusal.Type | null {
  if (isEnvironmentRefusal(cause)) return cause;
  return typeof cause === "object" && cause !== null && "cause" in cause
    ? environmentRefusal(cause.cause)
    : null;
}

// The machine waits on Cloudflare twice, and its first tunnel may download cloudflared.
const TURN_ON_TIMEOUT_MS = 180_000;

/** Asks the machine itself, so this device must be connected to it. */
const turnOnEnvironmentTunnel = Effect.fn("clientRuntime.relay.turnOnEnvironmentTunnel")(function* (
  environmentId: EnvironmentId,
  insteadOf: EnvironmentId | undefined,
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
        request: ({ client, headers }) =>
          client.tunnel({ headers, payload: { enabled: true, insteadOf } }),
      }),
    )
    .pipe(
      Effect.mapError((cause) => {
        const refusal = environmentRefusal(cause);
        // The machine's own reason stands alone: clients show it under a title that says what failed.
        return new ConnectTunnelError({
          ...(refusal === null
            ? translatableMessage(
                msg("The machine did not answer. Check that this device is still connected to it."),
              )
            : refusal._tag === "EnvironmentScopeRequiredError"
              ? translatableMessage(
                  msg("This connection needs the Manage relay permission to turn a tunnel on."),
                )
              : { message: refusal.message }),
          cause,
        });
      }),
    );
});

export interface ConnectTunnelSwitchInput {
  readonly accountId: string;
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
  /** A machine whose tunnel is turned off to make room, once this one is connected. */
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
  const { insteadOf } = input;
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
  const { tunnelLimitReached } = yield* turnOnEnvironmentTunnel(input.environmentId, insteadOf);
  if (tunnelLimitReached !== undefined) return { _tag: "LimitReached", limit: tunnelLimitReached };
  // Only now: its tunnel may be the only way back to that machine.
  if (insteadOf !== undefined) yield* turnOff(insteadOf);
  return { _tag: "Switched" };
});
