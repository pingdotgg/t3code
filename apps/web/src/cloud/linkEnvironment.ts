import * as Effect from "effect/Effect";
import { msg, type Msg } from "gt-react";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { HttpClient } from "effect/http";
import {
  type EnvironmentCloudLinkStateResult,
  type EnvironmentConnectReachability,
  EnvironmentHttpBadRequestError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
  EnvironmentId,
  WS_METHODS,
} from "@t3tools/contracts";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { LinkedEnvironments } from "@t3tools/client-runtime/live-agents";
import { request, runStream } from "@t3tools/client-runtime/rpc";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";

import { m } from "../i18n/messages";
import {
  finishRelayClientInstall,
  reportRelayClientInstallProgress,
  requestRelayClientInstallConfirmation,
} from "./relayClientInstallDialog";

export class CloudEnvironmentLinkError extends Schema.TaggedError<CloudEnvironmentLinkError>()(
  "CloudEnvironmentLinkError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    traceId: Schema.optional(Schema.String),
  },
) {}

// Keeps the environment's own reason, such as Live agents not being configured.
const relayClientRpcError = (message: string) => (cause: unknown) =>
  new CloudEnvironmentLinkError({
    message:
      cause instanceof Error && cause.message
        ? m(msg`${{ message: message.replace(/\.$/, "") }}: ${{ detail: cause.message }}`)
        : message,
    cause,
  });

const ensureRelayClientAvailable = Effect.fn("linkEnvironment.ensureRelayClientAvailable")(
  function* (
    environmentId: EnvironmentId,
  ): Effect.fn.Return<void, CloudEnvironmentLinkError, EnvironmentRegistry.EnvironmentRegistry> {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const status = yield* registry
      .run(environmentId, request(WS_METHODS.cloudGetRelayClientStatus, {}))
      .pipe(
        Effect.mapError(relayClientRpcError(m(msg("Could not check relay client availability.")))),
      );
    if (status.status === "available") return;
    if (status.status === "unsupported") {
      return yield* new CloudEnvironmentLinkError({
        message: m(
          msg`T3 Code cannot install the relay client automatically on ${{ platform: status.platform }}-${{ arch: status.arch }}.`,
        ),
      });
    }

    const confirmed = yield* Effect.tryPromise({
      try: () => requestRelayClientInstallConfirmation(status.version),
      catch: relayClientRpcError(m(msg("Could not confirm relay client installation."))),
    });
    if (!confirmed) {
      return yield* new CloudEnvironmentLinkError({
        message: m(msg("Relay client installation was cancelled.")),
      });
    }

    const installed = yield* registry
      .runStream(
        environmentId,
        runStream(WS_METHODS.cloudInstallRelayClient, {}).pipe(
          Stream.tap((event) => Effect.sync(() => reportRelayClientInstallProgress(event))),
        ),
      )
      .pipe(
        Stream.runLast,
        Effect.mapError(relayClientRpcError(m(msg("Could not install the relay client.")))),
        Effect.ensuring(Effect.sync(finishRelayClientInstall)),
      );
    if (Option.isNone(installed) || installed.value.type !== "complete") {
      return yield* new CloudEnvironmentLinkError({
        message: m(msg("The relay client install completed without a final status.")),
      });
    }
    const installedStatus = installed.value.status;
    if (installedStatus.status !== "available") {
      return yield* new CloudEnvironmentLinkError({
        message:
          installedStatus.status === "unsupported"
            ? m(
                msg`T3 Code cannot install the relay client automatically on ${{ platform: installedStatus.platform }}-${{ arch: installedStatus.arch }}.`,
              )
            : m(msg("The relay client is still unavailable after installation.")),
      });
    }
  },
);

const isEnvironmentCloudApiError = Schema.is(
  Schema.Union([
    EnvironmentHttpBadRequestError,
    EnvironmentHttpUnauthorizedError,
    EnvironmentHttpInternalServerError,
  ]),
);

function findEnvironmentCloudApiError(cause: unknown): { readonly message: string } | null {
  if (isEnvironmentCloudApiError(cause)) {
    return cause;
  }
  if (typeof cause !== "object" || cause === null) {
    return null;
  }
  return "cause" in cause ? findEnvironmentCloudApiError(cause.cause) : null;
}

/** `msg()` sentences: the failure alone, and the same failure followed by the server's `{detail}`. */
interface EnvironmentFailureCopy {
  readonly message: string;
  readonly withDetail: (values: { detail: string }) => string | Msg;
}

const environmentApiError = (copy: EnvironmentFailureCopy) => (cause: unknown) => {
  const environmentError = findEnvironmentCloudApiError(cause);
  return new CloudEnvironmentLinkError({
    message: environmentError
      ? m(copy.withDetail({ detail: environmentError.message }))
      : m(copy.message),
    cause,
  });
};

export interface CloudLinkTarget {
  readonly environmentId: EnvironmentId;
}

export type CloudLinkState = EnvironmentCloudLinkStateResult;

// Linking can install the relay client and start a managed tunnel before it answers.
const CLOUD_LINK_REQUEST_TIMEOUT_MS = 60_000;

type ConnectedEnvironmentHttpRequest<A, E, R> = Parameters<
  typeof executeConnectedEnvironmentHttpRequest<"connect", A, E, R>
>[0];

/** Runs on the target environment with this client's own credentials for it. */
const connectRequest = <A, E, R>(
  target: CloudLinkTarget,
  input: Omit<ConnectedEnvironmentHttpRequest<A, E, R>, "group" | "timeoutMs">,
  failure: EnvironmentFailureCopy,
) =>
  Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry, (registry) =>
    registry.run(
      target.environmentId,
      executeConnectedEnvironmentHttpRequest({
        ...input,
        group: "connect",
        timeoutMs: CLOUD_LINK_REQUEST_TIMEOUT_MS,
      }),
    ),
  ).pipe(Effect.mapError(environmentApiError(failure)));

type CloudLinkServices = EnvironmentRegistry.EnvironmentRegistry | HttpClient.HttpClient;

export const readCloudLinkState: (input: {
  readonly target: CloudLinkTarget;
}) => Effect.Effect<CloudLinkState | null, CloudEnvironmentLinkError, CloudLinkServices> =
  Effect.fn("linkEnvironment.readCloudLinkState")(function* (input: {
    readonly target: CloudLinkTarget;
  }) {
    return yield* connectRequest(
      input.target,
      {
        method: "GET",
        url: (urls) => urls.linkState(),
        request: ({ client, headers }) => client.linkState({ headers }),
      },
      {
        message: msg("Could not read environment cloud link state."),
        withDetail: ({ detail }: { detail: string }) =>
          msg`Could not read environment cloud link state: ${{ detail }}`,
      },
    );
  });

/** Runs the environment's T3 Connect reachability check now; the link state then reports it. */
export const checkCloudReachability: (input: {
  readonly target: CloudLinkTarget;
}) => Effect.Effect<EnvironmentConnectReachability, CloudEnvironmentLinkError, CloudLinkServices> =
  Effect.fn("linkEnvironment.checkCloudReachability")(function* (input: {
    readonly target: CloudLinkTarget;
  }) {
    return yield* connectRequest(
      input.target,
      {
        method: "POST",
        url: (urls) => urls.checkReachability(),
        request: ({ client, headers }) => client.checkReachability({ headers }),
      },
      {
        message: msg("Could not check T3 Connect."),
        withDetail: ({ detail }: { detail: string }) =>
          msg`Could not check T3 Connect: ${{ detail }}`,
      },
    );
  });

export const setCloudRemoteAccess: (input: {
  readonly target: CloudLinkTarget;
  readonly enabled: boolean;
}) => Effect.Effect<CloudLinkState, CloudEnvironmentLinkError, CloudLinkServices> = Effect.fn(
  "linkEnvironment.setCloudRemoteAccess",
)(function* (input: { readonly target: CloudLinkTarget; readonly enabled: boolean }) {
  return yield* connectRequest(
    input.target,
    {
      method: "POST",
      url: (urls) => urls.remoteAccess(),
      request: ({ client, headers }) =>
        client.remoteAccess({ headers, payload: { enabled: input.enabled } }),
    },
    input.enabled
      ? {
          message: msg("Could not turn on remote access."),
          withDetail: ({ detail }: { detail: string }) =>
            msg`Could not turn on remote access: ${{ detail }}`,
        }
      : {
          message: msg("Could not turn off remote access."),
          withDetail: ({ detail }: { detail: string }) =>
            msg`Could not turn off remote access: ${{ detail }}`,
        },
  );
});

/** Whether T3 Connect holds webhook requests while the environment is offline. */
export const setCloudWebhookHold: (input: {
  readonly target: CloudLinkTarget;
  readonly enabled: boolean;
}) => Effect.Effect<CloudLinkState, CloudEnvironmentLinkError, CloudLinkServices> = Effect.fn(
  "linkEnvironment.setCloudWebhookHold",
)(function* (input: { readonly target: CloudLinkTarget; readonly enabled: boolean }) {
  return yield* connectRequest(
    input.target,
    {
      method: "POST",
      url: (urls) => urls.webhookHold(),
      request: ({ client, headers }) =>
        client.webhookHold({ headers, payload: { enabled: input.enabled } }),
    },
    {
      message: msg("Could not change how webhooks wait for this environment."),
      withDetail: ({ detail }: { detail: string }) =>
        msg`Could not change how webhooks wait for this environment: ${{ detail }}`,
    },
  );
});

/** Drops every account link the environment holds, which also ends its remote access. */
export const unlinkEnvironmentFromCloud: (input: {
  readonly target: CloudLinkTarget;
}) => Effect.Effect<CloudLinkState, CloudEnvironmentLinkError, CloudLinkServices> = Effect.fn(
  "linkEnvironment.unlinkEnvironmentFromCloud",
)(function* (input: { readonly target: CloudLinkTarget }) {
  return yield* connectRequest(
    input.target,
    {
      method: "POST",
      url: (urls) => urls.unlink(),
      request: ({ client, headers }) => client.unlink({ headers }),
    },
    {
      message: msg("Could not unlink the environment from cloud."),
      withDetail: ({ detail }: { detail: string }) =>
        msg`Could not unlink the environment from cloud: ${{ detail }}`,
    },
  );
});

/** `managed` also turns on the environment's managed tunnel; `publish_only` only links it. */
export type CloudLinkMode = "managed" | "publish_only";

/**
 * Links the environment to the signed-in account through Live agents with a
 * link code it mints, then turns on its managed tunnel. It must be linked
 * before remote access.
 */
export const linkEnvironmentToCloud: (input: {
  readonly target: CloudLinkTarget;
  readonly mode?: CloudLinkMode;
}) => Effect.Effect<
  CloudLinkState | null,
  CloudEnvironmentLinkError,
  CloudLinkServices | LinkedEnvironments
> = Effect.fn("linkEnvironment.linkEnvironmentToCloud")(function* (input: {
  readonly target: CloudLinkTarget;
  readonly mode?: CloudLinkMode;
}) {
  const managed = (input.mode ?? "managed") === "managed";
  if (managed) {
    yield* ensureRelayClientAvailable(input.target.environmentId);
  }
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const { code } = yield* registry
    .run(input.target.environmentId, request(WS_METHODS.cloudCreateSpacetimeLinkCode, {}))
    .pipe(
      Effect.mapError(
        relayClientRpcError(m(msg("Could not get a link code from this environment."))),
      ),
    );
  const linked = yield* LinkedEnvironments;
  yield* linked.link(code).pipe(
    Effect.mapError(
      (cause) =>
        new CloudEnvironmentLinkError({
          message: m(
            msg`Could not link this environment to your account: ${{ detail: cause.message }}`,
          ),
          cause,
        }),
    ),
  );
  return managed
    ? yield* setCloudRemoteAccess({ target: input.target, enabled: true })
    : yield* readCloudLinkState({ target: input.target });
});
