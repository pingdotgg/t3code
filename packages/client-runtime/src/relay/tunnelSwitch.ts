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
import {
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
} from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { MarkedText, translatableMessage } from "../errors/translatable.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import * as ManagedRelay from "./managedRelay.ts";
import { requireSessionClerkToken, turnOffManagedRelayTunnel } from "./managedRelayState.ts";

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

interface TunnelTarget {
  readonly accountId: string;
  readonly environmentId: EnvironmentId;
}

class TunnelNotOnlineError extends Schema.TaggedError<TunnelNotOnlineError>()(
  "TunnelNotOnlineError",
  {},
) {}

// The machine gives a tunnel back that does not connect within this time.
const TUNNEL_ONLINE_CHECK = Schedule.spaced("5 seconds").pipe(
  Schedule.upTo({ duration: "60 seconds" }),
);

/** Whether the relay reaches the machine through its tunnel, for when the machine's answer is lost. */
const tunnelCameOnline = Effect.fn("clientRuntime.relay.tunnelCameOnline")(
  function* (registry: AtomRegistry.AtomRegistry, input: TunnelTarget) {
    const relay = yield* ManagedRelay.ManagedRelayClient;
    const { status } = yield* relay.getEnvironmentStatus({
      clerkToken: yield* requireSessionClerkToken(registry, input.accountId, "switch-tunnel"),
      scopes: [RelayEnvironmentStatusScope, RelayEnvironmentConnectScope],
      environmentId: input.environmentId,
    });
    if (status !== "online") return yield* new TunnelNotOnlineError();
  },
  Effect.retry(TUNNEL_ONLINE_CHECK),
  Effect.isSuccess,
);

// The machine waits on Cloudflare twice, and its first tunnel may download cloudflared.
const TURN_ON_TIMEOUT_MS = 180_000;

/** Asks the machine itself, so this device must be connected to it. */
const turnOnEnvironmentTunnel = Effect.fn("clientRuntime.relay.turnOnEnvironmentTunnel")(function* (
  registry: AtomRegistry.AtomRegistry,
  target: TunnelTarget,
  insteadOf: EnvironmentId | undefined,
) {
  const environments = yield* EnvironmentRegistry.EnvironmentRegistry;
  let asked = false;
  return yield* environments
    .run(
      target.environmentId,
      executeConnectedEnvironmentHttpRequest({
        group: "connect",
        method: "POST",
        url: (urls) => urls.tunnel(),
        timeoutMs: TURN_ON_TIMEOUT_MS,
        request: ({ client, headers }) => {
          asked = true;
          return client.tunnel({ headers, payload: { enabled: true, insteadOf } });
        },
      }),
    )
    .pipe(
      Effect.map(({ tunnelLimitReached }) => ({ tunnelLimitReached })),
      Effect.catch((cause) => {
        const refusal = environmentRefusal(cause);
        // The machine's own reason stands alone: clients show it under a title that says what failed.
        const failure = new ConnectTunnelError({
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
        // A phone that locks during a swap loses the answer, not the tunnel. Finish the swap then.
        const answerLost = asked && refusal === null && insteadOf !== undefined;
        return Effect.flatMap(
          answerLost ? tunnelCameOnline(registry, target) : Effect.succeed(false),
          (online) =>
            online ? Effect.succeed({ tunnelLimitReached: undefined }) : Effect.fail(failure),
        );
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
  const { tunnelLimitReached } = yield* turnOnEnvironmentTunnel(registry, input, insteadOf);
  if (tunnelLimitReached !== undefined) {
    if (insteadOf === undefined) return { _tag: "LimitReached", limit: tunnelLimitReached };
    // Over the limit already, as after a plan ends, so one machine's tunnel is not enough room.
    return yield* new ConnectTunnelError(
      translatableMessage(
        msg(
          "Your account has more tunnels on than its limit. Turn one off first, then turn this one on.",
        ),
      ),
    );
  }
  // Only now: its tunnel may be the only way back to that machine.
  if (insteadOf !== undefined) {
    yield* turnOff(insteadOf).pipe(
      Effect.retry({
        times: 3,
        schedule: Schedule.spaced("2 seconds"),
        while: (error) => error._tag !== "ConnectTunnelError",
      }),
    );
  }
  return { _tag: "Switched" };
});
