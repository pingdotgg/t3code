import { EnvironmentSupervisor, hostHttpBaseUrl } from "@t3tools/client-runtime/connection";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { findErrorTraceId } from "@t3tools/client-runtime/errors";
import { ManagedRelay, relayRequestFailureDetail } from "@t3tools/client-runtime/relay";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createEnvironmentCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthRelayConfigureScope, AuthRelayWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentHttpBadRequestError,
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import { EnvironmentCloudEndpointUnavailableError } from "@t3tools/contracts/environmentHttp";
import { RelayOkResponse, type RelayManagedEndpointProviderKind } from "@t3tools/contracts/relay";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { msg } from "gt-i18n";

import { RELAY_URL } from "../../cloud/config.ts";
import { loadOrCreateDeviceId } from "../../connection/backgroundActivity.ts";
import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { m } from "../../i18n/messages.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { updateLiveActivityRegistrationPreference } from "./pushRegistration.ts";

export class CloudEnvironmentLinkError extends Schema.TaggedError<CloudEnvironmentLinkError>()(
  "CloudEnvironmentLinkError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    traceId: Schema.optional(Schema.String),
    relayLinkCommitted: Schema.optionalKey(Schema.Literal(true)),
  },
) {}

export class LiveActivityEnvironmentUpdateError extends Schema.TaggedError<LiveActivityEnvironmentUpdateError>()(
  "LiveActivityEnvironmentUpdateError",
  {
    updatedEnvironments: Schema.Array(Schema.String),
    cause: Schema.Defect(),
  },
) {}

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

const isCloudEnvironmentLinkError = Schema.is(CloudEnvironmentLinkError);
export const isLiveActivityEnvironmentUpdateError = Schema.is(LiveActivityEnvironmentUpdateError);

const PUBLISH_ONLY_PROVIDER_KIND = "manual" satisfies RelayManagedEndpointProviderKind;
const CLOUD_LINK_REQUEST_TIMEOUT_MS = 60_000;
const decodeRelayOkResponse = Schema.decodeUnknownEffect(RelayOkResponse);

function findEnvironmentCloudApiError(cause: unknown): { readonly message: string } | null {
  if (isEnvironmentCloudApiError(cause)) return cause;
  if (typeof cause !== "object" || cause === null) return null;
  return "cause" in cause ? findEnvironmentCloudApiError(cause.cause) : null;
}

function cloudEnvironmentLinkError(
  message: string,
  withDetail: (detail: string) => string,
  options?: { readonly relayLinkCommitted: true },
) {
  return (cause: unknown) => {
    const environmentError = findEnvironmentCloudApiError(cause);
    const traceId = findErrorTraceId(cause);
    return new CloudEnvironmentLinkError({
      message: environmentError ? withDetail(environmentError.message) : message,
      cause,
      ...options,
      ...(traceId === null ? {} : { traceId }),
    });
  };
}

function decodedRelayClientError(url: string) {
  return (cause: ManagedRelay.ManagedRelayClientError) => {
    const failed = cause._tag === "ManagedRelayRequestFailedError" ? cause : undefined;
    const traceId = failed?.traceId;
    const detail = failed ? relayRequestFailureDetail(failed, m) : null;
    return new CloudEnvironmentLinkError({
      message: detail ? m(msg`${{ url }} failed: ${{ detail }}`) : m(msg`${{ url }} failed`),
      cause,
      ...(traceId ? { traceId } : {}),
    });
  };
}

function toCloudEnvironmentLinkError(cause: unknown, message: string): CloudEnvironmentLinkError {
  return isCloudEnvironmentLinkError(cause)
    ? cause
    : new CloudEnvironmentLinkError({ message, cause });
}

function endpointOrigin(httpBaseUrl: string) {
  const url = new URL(httpBaseUrl);
  return {
    localHttpHost: "127.0.0.1",
    localHttpPort: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
  };
}

const updateLinkedEnvironmentLiveActivityPreference = Effect.fn(
  "nitro.liveActivity.updateLinkedEnvironmentLiveActivityPreference",
)(function* (liveActivitiesEnabled: boolean) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  if (Option.isNone(yield* SubscriptionRef.get(supervisor.prepared))) {
    return "disconnected" as const;
  }

  return yield* executeConnectedEnvironmentHttpRequest<
    "connect",
    HttpClientResponse.HttpClientResponse,
    unknown,
    never
  >({
    group: "connect",
    method: "POST",
    url: (urls) => urls.liveActivityPreference(),
    timeoutMs: 8_000,
    requestInit: { redirect: "error" },
    isUnauthorizedResponse: (response) => response.status === 401,
    request: ({ client, headers }) =>
      client.liveActivityPreference({
        headers,
        payload: { liveActivitiesEnabled },
        responseMode: "response-only",
      }),
  }).pipe(
    Effect.flatMap((response) =>
      Effect.gen(function* () {
        if (response.status === 404) return "unsupported" as const;
        if (response.status === 200) {
          const json = yield* response.json;
          const result = yield* decodeRelayOkResponse(json);
          return result.ok ? ("updated" as const) : ("unlinked" as const);
        }
        return yield* new CloudEnvironmentLinkError({
          message: m(msg`Environment returned HTTP ${{ status: response.status }}.`),
        });
      }),
    ),
    Effect.mapError(
      cloudEnvironmentLinkError(
        m(msg("Could not update the environment's Live Activity preference.")),
        (detail) =>
          m(msg`Could not update the environment's Live Activity preference: ${{ detail }}`),
      ),
    ),
  );
});

const linkEnvironmentToCloudWithPreference = Effect.fn(
  "nitro.liveActivity.linkEnvironmentToCloudWithPreference",
)(function* (input: { readonly clerkToken: string; readonly liveActivitiesEnabled: boolean }) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const prepared = yield* SubscriptionRef.get(supervisor.prepared);
  if (Option.isNone(prepared)) {
    return yield* new CloudEnvironmentLinkError({
      message: m(msg("The environment is not connected.")),
    });
  }
  const { environmentId, target } = prepared.value;
  // Kept by the relay, so it names the host, not this phone's forwarder.
  const httpBaseUrl = hostHttpBaseUrl(prepared.value);
  const wsBaseUrl =
    target._tag === "PrimaryConnectionTarget"
      ? target.wsBaseUrl
      : httpBaseUrl.replace(/^http/, "ws");
  const relayUrl = RELAY_URL;

  yield* executeConnectedEnvironmentHttpRequest({
    group: "connect",
    method: "POST",
    url: (urls) => urls.preferences(),
    timeoutMs: CLOUD_LINK_REQUEST_TIMEOUT_MS,
    request: ({ client, headers }) =>
      client.preferences({ headers, payload: { publishAgentActivity: true } }),
  }).pipe(
    Effect.mapError(
      cloudEnvironmentLinkError(m(msg("Could not turn on agent activity publishing.")), (detail) =>
        m(msg`Could not turn on agent activity publishing: ${{ detail }}`),
      ),
    ),
  );

  const relayClient = yield* ManagedRelay.ManagedRelayClient;
  const deviceId = loadOrCreateDeviceId();
  const { liveActivitiesEnabled } = input;
  const challenge = yield* relayClient
    .createEnvironmentLinkChallenge({
      clerkToken: input.clerkToken,
      payload: {
        notificationsEnabled: true,
        liveActivitiesEnabled,
        managedTunnelsEnabled: false,
      },
    })
    .pipe(
      Effect.mapError(
        decodedRelayClientError(`${relayUrl}/v1/client/environment-link-challenges failed`),
      ),
    );
  const proof = yield* executeConnectedEnvironmentHttpRequest({
    group: "connect",
    method: "POST",
    url: (urls) => urls.linkProof(),
    timeoutMs: CLOUD_LINK_REQUEST_TIMEOUT_MS,
    request: ({ client, headers }) =>
      client.linkProof({
        headers,
        payload: {
          challenge: challenge.challenge,
          relayIssuer: relayUrl,
          endpoint: { httpBaseUrl, wsBaseUrl, providerKind: PUBLISH_ONLY_PROVIDER_KIND },
          origin: endpointOrigin(httpBaseUrl),
        },
      }),
  }).pipe(
    Effect.mapError(
      cloudEnvironmentLinkError(m(msg("Could not obtain environment link proof.")), (detail) =>
        m(msg`Could not obtain environment link proof: ${{ detail }}`),
      ),
    ),
  );
  const link = yield* relayClient
    .linkEnvironment({
      clerkToken: input.clerkToken,
      payload: {
        deviceId,
        proof,
        notificationsEnabled: true,
        liveActivitiesEnabled,
        managedTunnelsEnabled: false,
      },
    })
    .pipe(
      Effect.mapError(decodedRelayClientError(`${relayUrl}/v1/client/environment-links failed`)),
    );
  if (link.environmentId !== environmentId) {
    return yield* new CloudEnvironmentLinkError({
      message: m(msg("Relay returned credentials for a different environment.")),
    });
  }
  if (link.endpoint.providerKind !== PUBLISH_ONLY_PROVIDER_KIND) {
    return yield* new CloudEnvironmentLinkError({
      message: m(msg("Relay returned credentials for a different endpoint provider.")),
    });
  }

  yield* executeConnectedEnvironmentHttpRequest({
    group: "connect",
    method: "POST",
    url: (urls) => urls.relayConfig(),
    timeoutMs: CLOUD_LINK_REQUEST_TIMEOUT_MS,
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
  }).pipe(
    Effect.mapError(
      cloudEnvironmentLinkError(
        m(msg("Could not configure environment relay access.")),
        (detail) => m(msg`Could not configure environment relay access: ${{ detail }}`),
        { relayLinkCommitted: true },
      ),
    ),
  );
});

const updateLiveActivityPreferenceCommand = createEnvironmentCommand(connectionAtomRuntime, {
  label: "nitro:liveActivity:updatePreference",
  execute: updateLinkedEnvironmentLiveActivityPreference,
});

const linkLiveActivityEnvironmentCommand = createEnvironmentCommand(connectionAtomRuntime, {
  label: "nitro:liveActivity:linkEnvironment",
  execute: linkEnvironmentToCloudWithPreference,
});

function canManageConnect(
  environmentId: EnvironmentId,
  scope: typeof AuthRelayConfigureScope | typeof AuthRelayWriteScope,
): boolean {
  const policy = appAtomRegistry.get(
    serverEnvironment.configValueAtom(environmentId),
  )?.managedPolicy;
  return (
    readEnvironmentScope(environmentId, scope) &&
    managedCapabilityDenial(policy, "connect") === undefined
  );
}

/**
 * Updates this device's relay registration, every eligible linked environment, and local
 * preference. Returns `true` when at least one older environment needs an update.
 */
export async function applyLiveActivityUpdatesPreference(input: {
  readonly enabled: boolean;
  readonly previousEnabled: boolean;
  readonly clerkToken: string | null;
}): Promise<{ readonly someUnsupported: boolean }> {
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  const environments = [...catalog.entries.values()].map((entry) => ({
    environmentId: entry.target.environmentId,
    label: entry.target.label,
  }));

  try {
    await updateLiveActivityRegistrationPreference(input.enabled);
    let someUnsupported = false;

    if (input.clerkToken) {
      const results = await Promise.all(
        environments.map(async (env) => {
          const runUpdate = async (): Promise<
            "updated" | "unlinked" | "unsupported" | "disconnected"
          > => {
            const canUpdate = canManageConnect(env.environmentId, AuthRelayWriteScope);
            let status: "updated" | "unlinked" | "unsupported" | "disconnected" = "unlinked";
            if (canUpdate) {
              const exit = await Effect.runPromiseExit(
                updateLiveActivityPreferenceCommand.run(appAtomRegistry, {
                  environmentId: env.environmentId,
                  input: input.enabled,
                }),
              );
              if (Exit.isFailure(exit)) {
                throw toCloudEnvironmentLinkError(
                  Cause.squash(exit.cause),
                  m(msg("Could not update the environment's Live Activity preference.")),
                );
              }
              status = exit.value;
            }
            if (status === "updated" || status === "disconnected") return status;
            if (
              !input.enabled ||
              !input.clerkToken ||
              !(
                canManageConnect(env.environmentId, AuthRelayConfigureScope) &&
                canManageConnect(env.environmentId, AuthRelayWriteScope)
              )
            ) {
              return status;
            }
            const linkExit = await Effect.runPromiseExit(
              linkLiveActivityEnvironmentCommand.run(appAtomRegistry, {
                environmentId: env.environmentId,
                input: { clerkToken: input.clerkToken, liveActivitiesEnabled: input.enabled },
              }),
            );
            if (Exit.isFailure(linkExit)) {
              throw toCloudEnvironmentLinkError(
                Cause.squash(linkExit.cause),
                m(msg("Could not configure environment relay access.")),
              );
            }
            return "updated";
          };

          try {
            return { env, result: Result.succeed(await runUpdate()) };
          } catch (error) {
            return { env, result: Result.fail(error) };
          }
        }),
      );

      const failure = results.find(({ result }) => Result.isFailure(result));
      if (failure && Result.isFailure(failure.result)) {
        const updatedEnvironments = results.flatMap(({ env, result }) => {
          const changed = Result.isSuccess(result)
            ? result.success === "updated"
            : isCloudEnvironmentLinkError(result.failure) &&
              result.failure.relayLinkCommitted === true;
          return changed ? [env.label] : [];
        });
        if (updatedEnvironments.length > 0) {
          throw new LiveActivityEnvironmentUpdateError({
            updatedEnvironments,
            cause: failure.result.failure,
          });
        }
        throw failure.result.failure;
      }

      someUnsupported = results.some(
        ({ result }) => Result.isSuccess(result) && result.success === "unsupported",
      );
    }

    await savePreferences({ liveActivitiesEnabled: input.enabled });
    return { someUnsupported };
  } catch (error) {
    await updateLiveActivityRegistrationPreference(input.previousEnabled).catch(() => undefined);
    throw error;
  }
}
