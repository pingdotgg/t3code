import { msg } from "gt-i18n";
import {
  MarkedText,
  markedTextEnglish,
  messageFromError,
  translatableMessage,
  withI18nMessage,
} from "../errors/translatable.ts";
import {
  EnvironmentAuthorizationError,
  clientRpcRequiredScopes,
  authScopeRequiredResponse,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type ClientGuardedRpcTag,
  type DaxiangApprovalState,
  type MeituanOidcStatus,
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
} from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RpcClientError } from "effect/rpc";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";

export class EnvironmentRpcUnavailableError extends Schema.TaggedError<
  EnvironmentRpcUnavailableError,
  { readonly brand: unique symbol }
>()("EnvironmentRpcUnavailableError", {
  environmentId: Schema.String,
  message: Schema.String,
  i18nMessage: Schema.optionalKey(MarkedText),
}) {}

export function environmentRpcUnavailable(target: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  return new EnvironmentRpcUnavailableError({
    environmentId: target.environmentId,
    ...translatableMessage(msg`${{ host: target.label }} is not connected.`),
  });
}

interface EnvironmentRpcRequestObservation {
  readonly environmentId: string;
  readonly environmentLabel: string;
  readonly method: string;
}

class EnvironmentRpcRequestObserver extends Context.Reference<{
  readonly observe: (
    request: EnvironmentRpcRequestObservation,
  ) => Effect.Effect<Effect.Effect<void>>;
}>("@t3tools/client-runtime/rpc/EnvironmentRpcRequestObserver", {
  defaultValue: () => ({
    observe: () => Effect.succeed(Effect.void),
  }),
}) {}

export type EnvironmentRpcTag = keyof WsRpcProtocolClient & string;
type RpcMethod<TTag extends EnvironmentRpcTag> = WsRpcProtocolClient[TTag];

export type EnvironmentSubscriptionRpcTag =
  | typeof WS_METHODS.sourceControlToolsSubscribe
  | typeof WS_METHODS.meituanToolsSubscribe
  | typeof WS_METHODS.wechatSubscribe
  | typeof WS_METHODS.daxiangApprovalSubscribe
  | typeof WS_METHODS.meituanOidcSubscribe
  | typeof WS_METHODS.skillsSubscribe
  | typeof WS_METHODS.providerAuthSubscribe
  | typeof WS_METHODS.providerInstallSubscribe
  | typeof ORCHESTRATION_V2_WS_METHODS.subscribeShell
  | typeof ORCHESTRATION_V2_WS_METHODS.subscribeThread
  | typeof WS_METHODS.peerLinksSubscribeThread
  | typeof ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput
  | typeof ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion
  | typeof ORCHESTRATION_V2_WS_METHODS.searchThreadStream
  | typeof WS_METHODS.subscribeAuthAccess
  | typeof WS_METHODS.subscribeServerConfig
  | typeof WS_METHODS.subscribeServerLifecycle
  | typeof WS_METHODS.workItemsSubscribe
  | typeof WS_METHODS.scheduledTasksSubscribe
  | typeof WS_METHODS.workflowsSubscribe
  | typeof WS_METHODS.workflowsCounts
  | typeof WS_METHODS.serverGetStorageCleanupReport
  | typeof WS_METHODS.serverGetDatabaseStorage
  | typeof WS_METHODS.subscribeTerminalMetadata
  | typeof WS_METHODS.subscribePreviewEvents
  | typeof WS_METHODS.subscribeHtmlPreviewTheme
  | typeof WS_METHODS.subscribeDiscoveredLocalServers
  | typeof WS_METHODS.subscribeDeviceState
  | typeof WS_METHODS.subscribeResourceTelemetry
  | typeof WS_METHODS.pullRequestsSubscribeRefreshes
  | typeof WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes
  | typeof WS_METHODS.botRouterSubscribeRefreshes
  | typeof WS_METHODS.subscribeVcsStatus
  | typeof WS_METHODS.subscribeVcsBranch
  | typeof WS_METHODS.subscribeWorktreeSetup
  | typeof WS_METHODS.subscribeProjectClones
  | typeof WS_METHODS.subscribeProjectImports
  | typeof WS_METHODS.terminalAttach
  | typeof WS_METHODS.terminalObserve;

export type EnvironmentStreamCommandRpcTag =
  | typeof WS_METHODS.serverNoiseHttp
  | typeof WS_METHODS.chatGptHandoffSubscribe
  | typeof WS_METHODS.cloudInstallRelayClient
  | typeof WS_METHODS.serverUpdateServerWithProgress
  | typeof WS_METHODS.gitRunStackedAction;

export type EnvironmentStreamRpcTag =
  | EnvironmentSubscriptionRpcTag
  | EnvironmentStreamCommandRpcTag;

export type EnvironmentUnaryRpcTag = Exclude<EnvironmentRpcTag, EnvironmentStreamRpcTag>;

export interface EnvironmentRpcSubscriptionObservation {
  readonly environmentId: string;
  readonly method: EnvironmentSubscriptionRpcTag;
  readonly input: unknown;
}

export class EnvironmentRpcSubscriptionObserver extends Context.Reference<{
  readonly observe: (
    subscription: EnvironmentRpcSubscriptionObservation,
  ) => Effect.Effect<Effect.Effect<void>>;
}>("@t3tools/client-runtime/rpc/EnvironmentRpcSubscriptionObserver", {
  defaultValue: () => ({
    observe: () => Effect.succeed(Effect.void),
  }),
}) {}

export const isRpcClientError = Schema.is(RpcClientError.RpcClientError);

/** The socket dropped before the reply arrived, so the server may or may not have applied it. */
export const isLostTransportCause = (cause: Cause.Cause<unknown>) =>
  // Closing the session interrupts the request, which can beat the protocol error.
  Cause.hasInterruptsOnly(cause) ||
  cause.reasons.some((reason) => reason._tag === "Fail" && isRpcClientError(reason.error));

const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);

export function scopeRequiredError(scope: AuthEnvironmentScope): EnvironmentAuthorizationError {
  const text = msg`This connection requires ${{ scope }}.`;
  return withI18nMessage(
    new EnvironmentAuthorizationError({
      ...authScopeRequiredResponse(scope),
      message: markedTextEnglish([text]),
    }),
    text,
  );
}

/** A subscription never retries an authorization failure on its own. */
export const isAuthorizationFailure = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) => reason._tag === "Fail" && isEnvironmentAuthorizationError(reason.error),
  );

const MAX_EXPECTED_FAILURE_RETRY_DELAY_MS = 30_000;
const STREAM_FAILURE_RETRY_DELAY = Duration.seconds(1);

export const subscriptionRetryDelay = (base: Duration.Input, retries: number) =>
  Duration.millis(
    Math.min(Duration.toMillis(base) * 2 ** retries, MAX_EXPECTED_FAILURE_RETRY_DELAY_MS),
  );

export type EnvironmentRpcInput<TTag extends EnvironmentRpcTag> = Parameters<RpcMethod<TTag>>[0];

export type EnvironmentRpcSuccess<TTag extends EnvironmentUnaryRpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Effect.Effect<infer A, any, any>
    ? A
    : never;

export type EnvironmentRpcFailure<TTag extends EnvironmentUnaryRpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Effect.Effect<any, infer E, any>
    ? E
    : never;

export type EnvironmentRpcStreamValue<TTag extends EnvironmentStreamRpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Stream.Stream<infer A, any, any>
    ? A
    : never;

export type EnvironmentRpcStreamFailure<TTag extends EnvironmentStreamRpcTag> =
  RpcMethod<TTag> extends (input: any, options?: any) => Stream.Stream<any, infer E, any>
    ? E
    : never;

export const currentSession = Effect.fn("EnvironmentRpc.currentSession", {
  attributes: routineSpan,
})(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  return yield* SubscriptionRef.get(supervisor.session).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(environmentRpcUnavailable(supervisor.target)),
        onSome: Effect.succeed,
      }),
    ),
  );
});

export const getInitialServerConfig = Effect.fn("EnvironmentRpc.getInitialServerConfig")(
  function* () {
    const session = yield* currentSession();
    return yield* session.initialConfig;
  },
);

/** Installed by the shared command boundary. A missing boundary denies protected writes. */
export class RpcPermissionGuard extends Context.Reference<{
  readonly authorize: (
    environmentId: EnvironmentId,
    method: string,
    input: unknown,
  ) => Effect.Effect<void, EnvironmentAuthorizationError>;
}>("@t3tools/client-runtime/rpc/RpcPermissionGuard", {
  defaultValue: () => ({
    authorize: (_environmentId, method, input) => {
      const scope = clientRpcRequiredScopes(method, input)[0];
      return scope === undefined ? Effect.void : Effect.fail(scopeRequiredError(scope));
    },
  }),
}) {}

const authorizeRequest = Effect.fn("EnvironmentRpc.authorize", { attributes: routineSpan })(
  function* (method: string, input: unknown) {
    if (clientRpcRequiredScopes(method, input).length === 0) return;
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const guard = yield* RpcPermissionGuard;
    yield* guard.authorize(supervisor.target.environmentId, method, input);
  },
);

export function sessionHasRpcMethod(session: RpcSession, tag: EnvironmentUnaryRpcTag): boolean {
  return typeof session.client[tag] === "function";
}

export const requestInSession = Effect.fn("EnvironmentRpc.request", { attributes: routineSpan })(
  function* <TTag extends EnvironmentUnaryRpcTag>(
    session: RpcSession,
    tag: TTag,
    input: EnvironmentRpcInput<TTag>,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    yield* Effect.annotateCurrentSpan({
      "environment.id": supervisor.target.environmentId,
      "rpc.method": tag,
    });
    yield* authorizeRequest(tag, input);
    const observer = yield* EnvironmentRpcRequestObserver;
    const method = session.client[tag] as (
      input: EnvironmentRpcInput<TTag>,
    ) => Effect.Effect<EnvironmentRpcSuccess<TTag>, EnvironmentRpcFailure<TTag>>;
    const completeObservation = yield* observer.observe({
      environmentId: supervisor.target.environmentId,
      environmentLabel: supervisor.target.label,
      method: tag,
    });
    return yield* method(input).pipe(Effect.ensuring(completeObservation));
  },
);

// The session-bound request owns the existing EnvironmentRpc.request span.
export const requestGuarded = Effect.fnUntraced(function* <TTag extends EnvironmentUnaryRpcTag>(
  tag: TTag,
  input: EnvironmentRpcInput<TTag>,
) {
  return yield* requestInSession(yield* currentSession(), tag, input);
});

export function runStreamGuarded<TTag extends EnvironmentStreamCommandRpcTag>(
  tag: TTag,
  input: EnvironmentRpcInput<TTag>,
): Stream.Stream<
  EnvironmentRpcStreamValue<TTag>,
  | EnvironmentRpcStreamFailure<TTag>
  | EnvironmentRpcUnavailableError
  | EnvironmentAuthorizationError,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  return Stream.unwrap(
    currentSession().pipe(Effect.map((session) => runStreamInSession(session, tag, input))),
  );
}

export function runStreamInSession<TTag extends EnvironmentStreamCommandRpcTag>(
  session: RpcSession,
  tag: TTag,
  input: EnvironmentRpcInput<TTag>,
): Stream.Stream<
  EnvironmentRpcStreamValue<TTag>,
  EnvironmentRpcStreamFailure<TTag> | EnvironmentAuthorizationError,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  const method = session.client[tag] as (
    input: EnvironmentRpcInput<TTag>,
  ) => Stream.Stream<EnvironmentRpcStreamValue<TTag>, EnvironmentRpcStreamFailure<TTag>>;
  return Stream.unwrap(authorizeRequest(tag, input).pipe(Effect.map(() => method(input)))).pipe(
    Stream.withSpan("EnvironmentRpc.runStream", {
      attributes: { "rpc.method": tag },
    }),
  );
}

interface SubscriptionOptions<TTag extends EnvironmentSubscriptionRpcTag> {
  /** Reports defects; the subscription then waits for the next session or resubscribe. */
  readonly onDefect?: (
    cause: Cause.Cause<EnvironmentRpcStreamFailure<TTag>>,
  ) => Effect.Effect<void, never, never>;
  readonly onExpectedFailure?: (
    cause: Cause.Cause<EnvironmentRpcStreamFailure<TTag>>,
  ) => Effect.Effect<void, never, never>;
  /** Runs when the inner subscription stream ends cleanly without failing or being interrupted. */
  readonly onComplete?: (session: RpcSession) => Effect.Effect<void, never, never>;
  readonly retryExpectedFailureAfter?: Duration.Input;
  readonly resubscribe?: Stream.Stream<unknown, never, never>;
  /** Start subscribing while the socket is synchronizing initial config, before `session` publishes. */
  readonly includeOpeningSession?: boolean;
}

function subscribeDynamicMapped<TTag extends EnvironmentSubscriptionRpcTag, A>(
  tag: TTag,
  makeInput: (session: RpcSession) => Effect.Effect<EnvironmentRpcInput<TTag>>,
  mapStream: (
    session: RpcSession,
    input: EnvironmentRpcInput<TTag>,
    stream: Stream.Stream<EnvironmentRpcStreamValue<TTag>, EnvironmentRpcStreamFailure<TTag>>,
  ) => Stream.Stream<A, EnvironmentRpcStreamFailure<TTag>>,
  options?: SubscriptionOptions<TTag> & { readonly retryValue?: A },
): Stream.Stream<
  A,
  EnvironmentRpcStreamFailure<TTag>,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const observer = yield* EnvironmentRpcSubscriptionObserver;
      const openingSession =
        options?.includeOpeningSession === true ? supervisor.openingSession : undefined;
      const readSession = () =>
        openingSession === undefined
          ? SubscriptionRef.get(supervisor.session)
          : SubscriptionRef.get(supervisor.session).pipe(
              Effect.filterOrElse(Option.isSome, () => SubscriptionRef.get(openingSession)),
            );
      const sessionChanges =
        openingSession === undefined
          ? SubscriptionRef.changes(supervisor.session)
          : Stream.merge(
              SubscriptionRef.changes(supervisor.session),
              SubscriptionRef.changes(openingSession),
            ).pipe(
              Stream.mapEffect(readSession),
              Stream.changesWith(
                (previous, next) => Option.getOrNull(previous) === Option.getOrNull(next),
              ),
            );
      const sessions =
        options?.resubscribe === undefined
          ? sessionChanges
          : Stream.merge(sessionChanges, options.resubscribe.pipe(Stream.mapEffect(readSession)));
      return sessions.pipe(
        Stream.switchMap(
          Option.match({
            onNone: () => Stream.empty,
            onSome: (session) => {
              const method = (
                tag === WS_METHODS.subscribeServerConfig
                  ? session.subscribeServerConfig
                  : session.client[tag]
              ) as (
                input: EnvironmentRpcInput<TTag>,
              ) => Stream.Stream<
                EnvironmentRpcStreamValue<TTag>,
                EnvironmentRpcStreamFailure<TTag>
              >;
              let expectedFailureRetries = 0;
              // Not reset by a first value: a stream can emit before every chunk failure.
              let streamFailureRetries = 0;
              const subscribeToSession = (): Stream.Stream<A, EnvironmentRpcStreamFailure<TTag>> =>
                Stream.suspend(() =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      const input = yield* makeInput(session);
                      const completeObservation = yield* observer.observe({
                        environmentId: supervisor.target.environmentId,
                        method: tag,
                        input,
                      });
                      const stream = mapStream(
                        session,
                        input,
                        Stream.suspend(() => method(input)),
                      ).pipe(
                        Stream.onFirst(() =>
                          Effect.sync(() => {
                            expectedFailureRetries = 0;
                          }),
                        ),
                      );
                      const completedStream =
                        options?.onComplete === undefined
                          ? stream
                          : Stream.concat(
                              stream,
                              Stream.fromEffect(options.onComplete(session)).pipe(Stream.drain),
                            );
                      return completedStream.pipe(Stream.ensuring(completeObservation));
                    }),
                  ).pipe(
                    Stream.tapCause((cause) =>
                      options?.onDefect !== undefined &&
                      cause.reasons.some(
                        (reason) =>
                          reason._tag === "Die" ||
                          (reason._tag === "Fail" &&
                            isRpcClientError(reason.error) &&
                            reason.error.reason._tag === "RpcClientDefect"),
                      )
                        ? options.onDefect(cause)
                        : Effect.void,
                    ),
                    Stream.catchCause((cause) => {
                      const retryAfter = (base: Duration.Input, retries: number) =>
                        Stream.fromEffect(Effect.sleep(subscriptionRetryDelay(base, retries))).pipe(
                          Stream.drain,
                          Stream.concat(subscribeToSession()),
                        );
                      const hasOnlyExpectedFailures =
                        cause.reasons.length > 0 &&
                        cause.reasons.every((reason) => reason._tag === "Fail");
                      const isTransportFailure =
                        hasOnlyExpectedFailures &&
                        cause.reasons.every(
                          (reason) => reason._tag === "Fail" && isRpcClientError(reason.error),
                        );
                      // The RPC client dies with a SchemaError when one stream chunk fails to
                      // decode, ending only that request while the socket stays open. A caller
                      // with `onDefect` owns its defect recovery.
                      const isChunkDecodeDefect =
                        options?.onDefect === undefined &&
                        cause.reasons.length > 0 &&
                        cause.reasons.every(
                          (reason) => reason._tag === "Die" && Schema.isSchemaError(reason.defect),
                        );
                      // Both end one stream while the session can stay healthy, so nothing else
                      // would replace it. A dead session is replaced by the supervisor, which
                      // interrupts this retry through switchMap. A finite search must settle
                      // rather than restart, so it keeps waiting for the next session.
                      const resubscribesOnSameSession =
                        tag !== ORCHESTRATION_V2_WS_METHODS.searchThreadStream;
                      if (isTransportFailure && !resubscribesOnSameSession) {
                        return Stream.fromEffect(
                          Effect.logWarning(
                            "Durable RPC subscription lost its transport; waiting for the next session.",
                            {
                              cause: Cause.pretty(cause),
                              method: tag,
                              environmentId: supervisor.target.environmentId,
                            },
                          ),
                        ).pipe(Stream.drain);
                      }
                      if (
                        resubscribesOnSameSession &&
                        (isTransportFailure || isChunkDecodeDefect)
                      ) {
                        return Stream.fromEffect(
                          Effect.logWarning(
                            "Durable RPC subscription stream ended; resubscribing.",
                            {
                              cause: Cause.pretty(cause),
                              method: tag,
                              environmentId: supervisor.target.environmentId,
                            },
                          ),
                        ).pipe(
                          Stream.drain,
                          Stream.concat(
                            options?.retryValue === undefined
                              ? Stream.empty
                              : Stream.succeed(options.retryValue),
                          ),
                          Stream.concat(
                            retryAfter(
                              options?.retryExpectedFailureAfter ?? STREAM_FAILURE_RETRY_DELAY,
                              streamFailureRetries++,
                            ),
                          ),
                        );
                      }
                      if (hasOnlyExpectedFailures && options?.onExpectedFailure !== undefined) {
                        const handled = Stream.fromEffect(options.onExpectedFailure(cause)).pipe(
                          Stream.drain,
                        );
                        if (
                          options.retryExpectedFailureAfter === undefined ||
                          isAuthorizationFailure(cause)
                        ) {
                          return handled;
                        }
                        return handled.pipe(
                          Stream.concat(
                            retryAfter(options.retryExpectedFailureAfter, expectedFailureRetries++),
                          ),
                        );
                      }
                      // A reported defect parks until the next session or resubscribe. Failing would
                      // end the whole subscription, so a mounted screen never syncs again.
                      if (options?.onDefect !== undefined && Cause.hasDies(cause)) {
                        return Stream.empty;
                      }
                      // Closing an RpcClient (e.g. a failed opening route) fails its open streams
                      // with an interrupt. Park until the next session rather than end for good.
                      if (Cause.hasInterruptsOnly(cause)) {
                        return Stream.empty;
                      }
                      return Stream.failCause(cause);
                    }),
                  ),
                );
              return subscribeToSession();
            },
          }),
        ),
      );
    }),
  ).pipe(
    Stream.withSpan("EnvironmentRpc.subscribe", {
      attributes: { "rpc.method": tag },
    }),
  );
}

function subscribeDynamic<TTag extends EnvironmentSubscriptionRpcTag>(
  tag: TTag,
  makeInput: (session: RpcSession) => Effect.Effect<EnvironmentRpcInput<TTag>>,
  options?: SubscriptionOptions<TTag>,
): Stream.Stream<
  EnvironmentRpcStreamValue<TTag>,
  EnvironmentRpcStreamFailure<TTag>,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  return subscribeDynamicMapped(tag, makeInput, (_session, _input, stream) => stream, options);
}

/** Tags each value before `switchMap` can buffer it across a session change. */
export function subscribeDynamicWithSession<TTag extends EnvironmentSubscriptionRpcTag>(
  tag: TTag,
  makeInput: (session: RpcSession) => Effect.Effect<EnvironmentRpcInput<TTag>>,
  options?: SubscriptionOptions<TTag>,
): Stream.Stream<
  readonly [session: RpcSession, value: EnvironmentRpcStreamValue<TTag>],
  EnvironmentRpcStreamFailure<TTag>,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  return subscribeDynamicMapped(
    tag,
    makeInput,
    (session, _input, stream) => stream.pipe(Stream.map((value) => [session, value] as const)),
    options,
  );
}

/**
 * Tags each value with the input of the attempt that produced it. Every
 * `makeInput` call starts an attempt, including a resubscribe on the same
 * session; `makeInput` must return a fresh object so the input identifies it.
 */
export function subscribeDynamicWithInput<TTag extends EnvironmentSubscriptionRpcTag>(
  tag: TTag,
  makeInput: (session: RpcSession) => Effect.Effect<EnvironmentRpcInput<TTag>>,
  options?: SubscriptionOptions<TTag>,
): Stream.Stream<
  readonly [input: EnvironmentRpcInput<TTag>, value: EnvironmentRpcStreamValue<TTag>],
  EnvironmentRpcStreamFailure<TTag>,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  return subscribeDynamicMapped(
    tag,
    makeInput,
    (_session, input, stream) => stream.pipe(Stream.map((value) => [input, value] as const)),
    options,
  );
}

export function subscribe<TTag extends EnvironmentSubscriptionRpcTag>(
  tag: TTag,
  input: EnvironmentRpcInput<TTag>,
  options?: SubscriptionOptions<TTag>,
): Stream.Stream<
  EnvironmentRpcStreamValue<TTag>,
  EnvironmentRpcStreamFailure<TTag>,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  return subscribeDynamic(tag, () => Effect.succeed(input), options);
}

const sessionCapabilities = (session: RpcSession) =>
  session.initialConfig.pipe(
    Effect.map((config) => config.environment.capabilities),
    Effect.mapError(
      (error) =>
        new RpcClientError.RpcClientError({
          reason: new RpcClientError.RpcClientDefect({ message: error.message, cause: error }),
        }),
    ),
  );

const toolStreamFor =
  (capability: "meituanTools" | "sourceControlToolMaintenance") =>
  <Tool, E>(session: RpcSession, _input: unknown, stream: Stream.Stream<readonly Tool[], E>) =>
    Stream.unwrap(
      sessionCapabilities(session).pipe(
        Effect.map((capabilities) =>
          (capabilities[capability] === true ? stream : Stream.succeed<readonly Tool[]>([])).pipe(
            Stream.map((tools) => ({ tools, retrying: false })),
          ),
        ),
      ),
    );

const retryingTools = { retryValue: { tools: [] as const, retrying: true } };
export const subscribeMeituanTools = (
  input: EnvironmentRpcInput<typeof WS_METHODS.meituanToolsSubscribe>,
) =>
  subscribeDynamicMapped(
    WS_METHODS.meituanToolsSubscribe,
    () => Effect.succeed(input),
    (session, _input, stream) =>
      toolStreamFor("meituanTools")(
        session,
        _input,
        stream.pipe(
          Stream.map((tools) =>
            tools.map((tool) =>
              tool.maintenanceCommand ? { ...tool, command: tool.maintenanceCommand } : tool,
            ),
          ),
        ),
      ),
    retryingTools,
  );
export const subscribeSourceControlTools = (
  input: EnvironmentRpcInput<typeof WS_METHODS.sourceControlToolsSubscribe>,
) =>
  subscribeDynamicMapped(
    WS_METHODS.sourceControlToolsSubscribe,
    () => Effect.succeed(input),
    toolStreamFor("sourceControlToolMaintenance"),
    retryingTools,
  );
const retryingDaxiangApproval: { retryValue: DaxiangApprovalState } = {
  retryValue: {
    status: "disabled",
    loggedIn: false,
    uid: null,
    expiresAt: null,
    error: null,
    records: [],
  },
};
export const subscribeDaxiangApproval = (
  input: EnvironmentRpcInput<typeof WS_METHODS.daxiangApprovalSubscribe>,
) =>
  subscribeDynamicMapped(
    WS_METHODS.daxiangApprovalSubscribe,
    () => Effect.succeed({ ...input, includeKms: input.includeKms ?? true }),
    (session, _input, stream) =>
      Stream.unwrap(
        sessionCapabilities(session).pipe(
          Effect.map((capabilities) =>
            capabilities.daxiangApprovalMonitor === true
              ? stream
              : Stream.succeed(retryingDaxiangApproval.retryValue),
          ),
        ),
      ),
    retryingDaxiangApproval,
  );

const retryingMeituanOidc: { retryValue: MeituanOidcStatus } = {
  retryValue: {
    status: "unauthenticated",
    modifiedAt: null,
    mis: null,
    error: null,
  },
};
export const subscribeMeituanOidc = (
  input: EnvironmentRpcInput<typeof WS_METHODS.meituanOidcSubscribe>,
) =>
  subscribeDynamicMapped(
    WS_METHODS.meituanOidcSubscribe,
    () => Effect.succeed(input),
    (session, _input, stream) =>
      Stream.unwrap(
        sessionCapabilities(session).pipe(
          Effect.map((capabilities) =>
            capabilities.meituanOidcAuth === true
              ? stream
              : Stream.succeed(retryingMeituanOidc.retryValue),
          ),
        ),
      ),
    retryingMeituanOidc,
  );

export const subscribeVcsBranch = (
  input: EnvironmentRpcInput<typeof WS_METHODS.subscribeVcsBranch>,
) =>
  subscribeDynamicMapped(
    WS_METHODS.subscribeVcsBranch,
    () => Effect.succeed(input),
    (session, _input, stream) =>
      Stream.unwrap(
        sessionCapabilities(session).pipe(
          Effect.map((capabilities) =>
            capabilities.vcsBranchStatus === true
              ? stream
              : session.client[WS_METHODS.subscribeVcsStatus]({
                  ...input,
                  includeRemote: false,
                }).pipe(
                  Stream.filter((event) => event._tag !== "remoteUpdated"),
                  Stream.map(({ local }) => ({ refName: local.refName, isRepo: local.isRepo })),
                ),
          ),
        ),
      ),
  );

export const refreshVcsBranch = Effect.fn("EnvironmentRpc.refreshVcsBranch")(function* (
  input: EnvironmentRpcInput<typeof WS_METHODS.vcsRefreshBranch>,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const session = yield* currentSession();
  const config = yield* session.initialConfig.pipe(
    Effect.mapError(
      (error) =>
        new EnvironmentRpcUnavailableError({
          environmentId: supervisor.target.environmentId,
          ...messageFromError(error),
        }),
    ),
  );
  if (config.environment.capabilities.vcsBranchStatus === true) {
    return yield* requestInSession(session, WS_METHODS.vcsRefreshBranch, input);
  }
  // Older hosts retain their existing status stream without adding per-row wake scans.
});

export const request = <TTag extends Exclude<EnvironmentUnaryRpcTag, ClientGuardedRpcTag>>(
  tag: TTag,
  input: EnvironmentRpcInput<TTag>,
) => requestGuarded(tag, input);

export const runStream = <
  TTag extends Exclude<EnvironmentStreamCommandRpcTag, ClientGuardedRpcTag>,
>(
  tag: TTag,
  input: EnvironmentRpcInput<TTag>,
) => runStreamGuarded(tag, input);
