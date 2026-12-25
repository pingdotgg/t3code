import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import {
  errorI18nMessage,
  type Marked,
  markedTextEnglish,
  MarkedText as MarkedTextSchema,
  type MarkedText,
} from "@t3tools/client-runtime/errors";
import { ManagedRelay, relayRequestFailureText } from "@t3tools/client-runtime/relay";
import { request, runStream } from "@t3tools/client-runtime/rpc";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import {
  EnvironmentCloudEndpointUnavailableError,
  type EnvironmentCloudLinkStateResult,
} from "@t3tools/contracts/environmentHttp";
import {
  EnvironmentHttpBadRequestError,
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { RelayManagedEndpointProviderKind } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg } from "gt-i18n";

import * as RelayClientInstall from "../services/RelayClientInstall.ts";

// Port of apps/web/src/cloud/linkEnvironment.ts. Every failure carries marked text the view
// resolves in its language.

export class CloudLinkError extends Schema.TaggedError<CloudLinkError>()("CloudLinkError", {
  message: Schema.String,
  i18nMessage: MarkedTextSchema,
  cause: Schema.optional(Schema.Defect()),
  traceId: Schema.optional(Schema.String),
}) {
  static of(text: MarkedText, extra: { cause?: unknown; traceId?: string } = {}) {
    return new CloudLinkError({
      message: markedTextEnglish(text),
      i18nMessage: text,
      ...(extra.cause === undefined ? {} : { cause: extra.cause }),
      ...(extra.traceId === undefined ? {} : { traceId: extra.traceId }),
    });
  }
}

export const isCloudLinkError = Schema.is(CloudLinkError);

const failWith = (text: string) => (cause: unknown) => CloudLinkError.of([text], { cause });

const isEnvironmentCloudApiError = Schema.is(
  Schema.Union([
    EnvironmentHttpBadRequestError,
    EnvironmentHttpUnauthorizedError,
    EnvironmentHttpForbiddenError,
    EnvironmentHttpConflictError,
    EnvironmentHttpInternalServerError,
    EnvironmentCloudEndpointUnavailableError,
  ]),
);

function findEnvironmentCloudApiError(cause: unknown): { readonly message: string } | null {
  if (isEnvironmentCloudApiError(cause)) return cause;
  if (typeof cause !== "object" || cause === null) return null;
  return "cause" in cause ? findEnvironmentCloudApiError(cause.cause) : null;
}

/** The failure alone, and the same failure followed by the server's `{detail}`. */
interface FailureCopy {
  readonly message: (detail?: string) => Marked;
}

const copy = (message: Marked, withDetail: (detail: string) => Marked): FailureCopy => ({
  message: (detail) => (detail === undefined ? message : withDetail(detail)),
});

const environmentApiError = (failure: FailureCopy) => (cause: unknown) => {
  const environmentError = findEnvironmentCloudApiError(cause);
  return CloudLinkError.of(
    [environmentError ? failure.message(environmentError.message) : failure.message()],
    { cause },
  );
};

function relayClientError(message: Marked) {
  return (cause: ManagedRelay.ManagedRelayClientError) => {
    const failed = cause._tag === "ManagedRelayRequestFailedError" ? cause : undefined;
    const traceId = "traceId" in cause ? (cause.traceId ?? undefined) : undefined;
    const detail = (failed && relayRequestFailureText(failed)) ?? errorI18nMessage(cause);
    const detailText = detail ?? (cause.message ? [cause.message] : null);
    return CloudLinkError.of(
      detailText === null
        ? [message]
        : [
            msg`${{ message: markedTextEnglish([message]) }}: ${{ detail: markedTextEnglish(detailText) }}`,
          ],
      { cause, ...(traceId ? { traceId } : {}) },
    );
  };
}

const ensureRelayClientAvailable = Effect.fn("linkEnvironment.ensureRelayClientAvailable")(
  function* (environmentId: EnvironmentId) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const install = yield* RelayClientInstall.RelayClientInstall;
    const status = yield* registry
      .run(environmentId, request(WS_METHODS.cloudGetRelayClientStatus, {}))
      .pipe(Effect.mapError(failWith(msg("Could not check relay client availability."))));
    if (status.status === "available") return;
    if (status.status === "unsupported") {
      return yield* CloudLinkError.of([
        msg`T3 Code cannot install the relay client automatically on ${{ platform: status.platform }}-${{ arch: status.arch }}.`,
      ]);
    }
    const confirmed = yield* install
      .confirm(status.version)
      .pipe(Effect.mapError(failWith(msg("Could not confirm relay client installation."))));
    if (!confirmed) {
      return yield* CloudLinkError.of([msg("Relay client installation was cancelled.")]);
    }
    const installed = yield* registry
      .runStream(
        environmentId,
        runStream(WS_METHODS.cloudInstallRelayClient, {}).pipe(
          Stream.tap((event) => install.progress(event)),
        ),
      )
      .pipe(
        Stream.runLast,
        Effect.mapError(failWith(msg("Could not install the relay client."))),
        Effect.ensuring(install.finish),
      );
    if (Option.isNone(installed) || installed.value.type !== "complete") {
      return yield* CloudLinkError.of([
        msg("The relay client install completed without a final status."),
      ]);
    }
    const installedStatus = installed.value.status;
    if (installedStatus.status !== "available") {
      return yield* CloudLinkError.of([
        installedStatus.status === "unsupported"
          ? msg`T3 Code cannot install the relay client automatically on ${{ platform: installedStatus.platform }}-${{ arch: installedStatus.arch }}.`
          : msg("The relay client is still unavailable after installation."),
      ]);
    }
  },
);

function endpointOrigin(httpBaseUrl: string) {
  const url = new URL(httpBaseUrl);
  return {
    localHttpHost: "127.0.0.1",
    localHttpPort: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
  };
}

const MANAGED_ENDPOINT_PROVIDER_KIND =
  "cloudflare_tunnel" satisfies RelayManagedEndpointProviderKind;
const PUBLISH_ONLY_PROVIDER_KIND = "manual" satisfies RelayManagedEndpointProviderKind;

// Linking can install the relay client and start a managed tunnel before it answers.
const CLOUD_LINK_REQUEST_TIMEOUT_MS = 60_000;
const TUNNEL_UNLINK_TIMEOUT_MS = 15_000;

type ConnectedEnvironmentHttpRequest<A, E, R> = Parameters<
  typeof executeConnectedEnvironmentHttpRequest<"connect", A, E, R>
>[0];

/** Runs on the target environment with this client's own credentials for it. */
const connectRequest = <A, E, R>(
  environmentId: EnvironmentId,
  input: Omit<ConnectedEnvironmentHttpRequest<A, E, R>, "group" | "timeoutMs">,
  failure: FailureCopy,
  timeoutMs = CLOUD_LINK_REQUEST_TIMEOUT_MS,
) =>
  Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry, (registry) =>
    registry.run(
      environmentId,
      executeConnectedEnvironmentHttpRequest({
        ...input,
        group: "connect",
        timeoutMs,
      }),
    ),
  ).pipe(Effect.mapError(environmentApiError(failure)));

const preparedEndpoint = (environmentId: EnvironmentId) =>
  Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry, (registry) =>
    registry.run(
      environmentId,
      Effect.flatMap(EnvironmentSupervisor.EnvironmentSupervisor, (supervisor) =>
        SubscriptionRef.get(supervisor.prepared),
      ),
    ),
  ).pipe(
    Effect.mapError(
      environmentApiError(
        copy(
          msg("Could not reach the environment."),
          (detail) => msg`Could not reach the environment: ${{ detail }}`,
        ),
      ),
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(CloudLinkError.of([msg("The environment is not connected.")])),
        onSome: ({ httpBaseUrl, target }) =>
          Effect.succeed({
            httpBaseUrl,
            wsBaseUrl:
              target._tag === "PrimaryConnectionTarget"
                ? target.wsBaseUrl
                : httpBaseUrl.replace(/^http/, "ws"),
          }),
      }),
    ),
  );

export type CloudLinkState = EnvironmentCloudLinkStateResult;

export const readCloudLinkState = Effect.fn("linkEnvironment.readCloudLinkState")(function* (
  environmentId: EnvironmentId,
) {
  return yield* connectRequest(
    environmentId,
    {
      method: "GET",
      url: (urls) => urls.linkState(),
      request: ({ client, headers }) => client.linkState({ headers }),
    },
    copy(
      msg("Could not read environment cloud link state."),
      (detail) => msg`Could not read environment cloud link state: ${{ detail }}`,
    ),
  );
});

/** Runs the environment's T3 Connect reachability check now; the link state then reports it. */
export const checkCloudReachability = Effect.fn("linkEnvironment.checkCloudReachability")(
  function* (environmentId: EnvironmentId) {
    return yield* connectRequest(
      environmentId,
      {
        method: "POST",
        url: (urls) => urls.checkReachability(),
        request: ({ client, headers }) => client.checkReachability({ headers }),
      },
      copy(
        msg("Could not check T3 Connect."),
        (detail) => msg`Could not check T3 Connect: ${{ detail }}`,
      ),
    );
  },
);

export const updateCloudPreferences = Effect.fn("linkEnvironment.updateCloudPreferences")(
  function* (
    environmentId: EnvironmentId,
    payload: {
      readonly publishAgentActivity: boolean;
      readonly holdWebhooksWhileOffline?: boolean;
    },
  ) {
    return yield* connectRequest(
      environmentId,
      {
        method: "POST",
        url: (urls) => urls.preferences(),
        request: ({ client, headers }) => client.preferences({ headers, payload }),
      },
      copy(
        msg("Could not update environment cloud preferences."),
        (detail) => msg`Could not update environment cloud preferences: ${{ detail }}`,
      ),
    );
  },
);

export const unlinkEnvironmentFromCloud = Effect.fn("linkEnvironment.unlinkEnvironmentFromCloud")(
  function* (
    environmentId: EnvironmentId,
    clerkToken: string | null,
    /** This client reaches the environment through the tunnel that goes away. */
    throughTunnel = false,
  ) {
    const local = connectRequest(
      environmentId,
      {
        method: "POST",
        url: (urls) => urls.unlink(),
        request: ({ client, headers }) => client.unlink({ headers }),
      },
      copy(
        msg("Could not unlink the environment from cloud."),
        (detail) => msg`Could not unlink the environment from cloud: ${{ detail }}`,
      ),
      throughTunnel ? TUNNEL_UNLINK_TIMEOUT_MS : CLOUD_LINK_REQUEST_TIMEOUT_MS,
    );
    // The tunnel closes before the environment can answer through it. Removing the link from
    // T3 Connect below ends the tunnel either way, so only an answer counts as a refusal here.
    yield* throughTunnel && clerkToken !== null
      ? local.pipe(
          Effect.catchIf(
            (error) => findEnvironmentCloudApiError(error.cause) === null,
            () => Effect.void,
          ),
        )
      : local;
    if (clerkToken === null) return;
    const relayClient = yield* ManagedRelay.ManagedRelayClient;
    yield* relayClient
      .unlinkEnvironment({ clerkToken, environmentId })
      .pipe(
        Effect.mapError(
          relayClientError(
            msg("Disconnected locally, but T3 Connect did not confirm it removed this environment"),
          ),
        ),
      );
  },
);

export type CloudLinkMode = "managed" | "publish_only";

export const linkEnvironmentToCloud = Effect.fn("linkEnvironment.linkEnvironmentToCloud")(
  function* (environmentId: EnvironmentId, clerkToken: string, mode: CloudLinkMode) {
    const relayClient = yield* ManagedRelay.ManagedRelayClient;
    const relayUrl = relayClient.relayUrl;
    const managedTunnelsEnabled = mode === "managed";
    const providerKind = managedTunnelsEnabled
      ? MANAGED_ENDPOINT_PROVIDER_KIND
      : PUBLISH_ONLY_PROVIDER_KIND;
    // The environment only signs a proof for the loopback origin this request reaches it on.
    const endpoint = yield* preparedEndpoint(environmentId);
    if (managedTunnelsEnabled) yield* ensureRelayClientAvailable(environmentId);

    const challenge = yield* relayClient
      .createEnvironmentLinkChallenge({
        clerkToken,
        payload: { notificationsEnabled: true, liveActivitiesEnabled: true, managedTunnelsEnabled },
      })
      .pipe(
        Effect.mapError(
          relayClientError(
            msg`${{ url: `${relayUrl}/v1/client/environment-link-challenges` }} failed`,
          ),
        ),
      );
    const proof = yield* connectRequest(
      environmentId,
      {
        method: "POST",
        url: (urls) => urls.linkProof(),
        request: ({ client, headers }) =>
          client.linkProof({
            headers,
            payload: {
              challenge: challenge.challenge,
              relayIssuer: relayUrl,
              endpoint: { ...endpoint, providerKind },
              origin: endpointOrigin(endpoint.httpBaseUrl),
            },
          }),
      },
      copy(
        msg("Could not obtain environment link proof."),
        (detail) => msg`Could not obtain environment link proof: ${{ detail }}`,
      ),
    );
    const link = yield* relayClient
      .linkEnvironment({
        clerkToken,
        payload: {
          proof,
          notificationsEnabled: true,
          liveActivitiesEnabled: true,
          managedTunnelsEnabled,
        },
      })
      .pipe(
        Effect.mapError(
          relayClientError(msg`${{ url: `${relayUrl}/v1/client/environment-links` }} failed`),
        ),
      );
    if (link.environmentId !== environmentId) {
      return yield* CloudLinkError.of([
        msg("Relay returned credentials for a different environment."),
      ]);
    }
    if (link.endpoint.providerKind !== providerKind) {
      return yield* CloudLinkError.of([
        msg("Relay returned credentials for a different endpoint provider."),
      ]);
    }
    yield* connectRequest(
      environmentId,
      {
        method: "POST",
        url: (urls) => urls.relayConfig(),
        request: ({ client, headers }) =>
          client.relayConfig({
            headers,
            payload: {
              relayUrl,
              relayIssuer: link.relayIssuer,
              cloudUserId: link.cloudUserId,
              environmentCredential: link.environmentCredential,
              cloudMintPublicKey: link.cloudMintPublicKey,
              endpointRuntime: link.endpointRuntime,
            },
          }),
      },
      copy(
        msg("Could not configure environment relay access."),
        (detail) => msg`Could not configure environment relay access: ${{ detail }}`,
      ),
    );
  },
);
