// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous hashing keeps code consumption atomic.
import * as NodeCrypto from "node:crypto";

import {
  ComputerUseApproveRequestInput,
  ComputerUseEnterTextInput,
  ComputerUseErrorCode,
  ComputerUseRequestAccessInput,
  ComputerUseTargetWindow,
  type ComputerUseActionEffect,
  type ComputerUseActionResult,
  type ComputerUseApprovalRequest,
  type ComputerUseCaller,
  type ComputerUseClickControlInput,
  type ComputerUseElementSummary,
  type ComputerUseGetWindowStateInput,
  type ComputerUseGrantSummary,
  type ComputerUseHostCapabilities,
  type ComputerUseHostClickControlInput,
  type ComputerUseHostEnterTextInput,
  type ComputerUseHostGetWindowStateInput,
  type ComputerUseMintExternalPairingResult,
  type ComputerUsePermissionsState,
  type ComputerUseSnapshot,
  type ComputerUseWindowStateResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  canClick,
  canEnterText,
  copyCaller,
  copyTarget,
  isDenylisted,
  redactElement,
  sameCaller,
  sameWindow,
} from "./policy.ts";

export class ComputerUseError extends Schema.TaggedError<
  ComputerUseError,
  { readonly brand: unique symbol }
>()("ComputerUseError", {
  code: ComputerUseErrorCode,
}) {
  override get message() {
    return this.code;
  }
}

type Operation<A> = Effect.Effect<A, ComputerUseError>;

export type ComputerUseTransportCaller = ComputerUseCaller & {
  /** Recheck the transport's revocation fence synchronously before admitting new work. */
  readonly isAuthorized?: () => boolean;
};

export class ComputerUseHostBridge extends Context.Service<
  ComputerUseHostBridge,
  {
    readonly supported?: boolean;
    readonly checkPermissions: () => Operation<ComputerUsePermissionsState>;
    readonly listWindows: () => Operation<readonly ComputerUseTargetWindow[]>;
    readonly getWindowState: (
      input: ComputerUseHostGetWindowStateInput,
    ) => Operation<ComputerUseWindowStateResult>;
    readonly clickControl: (
      input: ComputerUseHostClickControlInput,
    ) => Operation<ComputerUseActionEffect>;
    readonly enterText: (
      input: ComputerUseHostEnterTextInput,
    ) => Operation<ComputerUseActionEffect>;
    readonly stop: (generation: number) => Operation<void>;
  }
>()("t3/computerUse/ComputerUseService/ComputerUseHostBridge") {}

export class ComputerUseService extends Context.Service<
  ComputerUseService,
  {
    readonly getState: () => Effect.Effect<ComputerUseSnapshot>;
    readonly stateChanges: Stream.Stream<ComputerUseSnapshot>;
    readonly setEnabled: (enabled: boolean) => Operation<ComputerUseSnapshot>;
    readonly refreshPermissions: () => Operation<ComputerUseSnapshot>;
    readonly listEligibleWindows: () => Operation<ComputerUseTargetWindow[]>;
    readonly approveRequest: (
      input: ComputerUseApproveRequestInput,
    ) => Operation<ComputerUseSnapshot>;
    readonly denyRequest: (input: {
      readonly requestId: string;
      readonly reason?: string;
    }) => Operation<ComputerUseSnapshot>;
    readonly stop: () => Operation<ComputerUseSnapshot>;
    readonly revoke: () => Operation<ComputerUseSnapshot>;
    readonly revokeSession: (sessionId: string) => Operation<ComputerUseSnapshot>;
    readonly onHostConnected: (
      capabilities?: ComputerUseHostCapabilities,
    ) => Operation<ComputerUseSnapshot>;
    readonly onHostDisconnected: () => Operation<ComputerUseSnapshot>;
    readonly isObservationAvailable: Effect.Effect<boolean>;
    readonly isAvailableForCaller: (caller: ComputerUseTransportCaller) => Effect.Effect<boolean>;
    readonly requestAccess: (
      caller: ComputerUseTransportCaller,
      input: ComputerUseRequestAccessInput,
    ) => Operation<ComputerUseGrantSummary>;
    readonly getWindowState: (
      caller: ComputerUseCaller,
      input: ComputerUseGetWindowStateInput,
    ) => Operation<ComputerUseWindowStateResult>;
    readonly clickControl: (
      caller: ComputerUseCaller,
      input: ComputerUseClickControlInput,
    ) => Operation<ComputerUseActionResult>;
    readonly enterText: (
      caller: ComputerUseCaller,
      input: ComputerUseEnterTextInput,
    ) => Operation<ComputerUseActionResult>;
    readonly mintExternalPairing: () => Operation<ComputerUseMintExternalPairingResult>;
    readonly redeemExternalPairing: (
      code: string,
      clientName: string,
    ) => Operation<ComputerUseCaller>;
    readonly disconnectExternalSession: (sessionId: string) => Operation<ComputerUseSnapshot>;
  }
>()("t3/computerUse/ComputerUseService") {}

type ActiveAction = NonNullable<ComputerUseGrantSummary["activeAction"]>;
type Pending = {
  readonly request: ComputerUseApprovalRequest;
  readonly reply: Deferred.Deferred<ComputerUseGrantSummary, ComputerUseError>;
};
type ActionRef = { readonly hostRefId: string; readonly click: boolean; readonly type: boolean };
type Observation = {
  readonly snapshotId: string;
  readonly hostSnapshotId: string;
  readonly refs: ReadonlyMap<string, ActionRef>;
};

const pairingLifetimeMs = 120_000;
const digest = (code: string) => NodeCrypto.createHash("sha256").update(code).digest();
const formatTime = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const validApproval = Schema.is(ComputerUseApproveRequestInput);
const validRequest = Schema.is(ComputerUseRequestAccessInput);
const validTextInput = Schema.is(ComputerUseEnterTextInput);
const validCode = Schema.is(ComputerUseErrorCode);

const make = Effect.fn("ComputerUseService.make")(function* () {
  const platform = yield* HostProcess.Platform;
  const host = yield* ComputerUseHostBridge;
  const supported = platform === "darwin" && host.supported !== false;
  const clock = yield* Clock.Clock;
  const updates = yield* Effect.acquireRelease(
    PubSub.sliding<ComputerUseSnapshot>(16),
    PubSub.shutdown,
  );
  let enabled = false;
  let hostConnected = false;
  let supportsObserve = false;
  let supportsControl = false;
  let connectionRevision = 0;
  let permissions: ComputerUsePermissionsState | null = null;
  let generation = 0;
  let pending: Pending | undefined;
  let grant: ComputerUseGrantSummary | undefined;
  let observation: Observation | undefined;
  let lease: symbol | undefined;
  let openingSessionId: string | undefined;
  let activeAction: ActiveAction | null = null;
  let stopPending = false;
  let barrier: Deferred.Deferred<void> | undefined;
  let pairing: { hash: Buffer; expiresAt: string; deadline: bigint } | undefined;
  const connections = new Map<
    string,
    ComputerUseSnapshot["externalPairing"]["activeConnections"][number]
  >();

  const now = () => formatTime(clock.currentTimeMillisUnsafe());
  const livePairing = () =>
    pairing && clock.monotonicTimeNanosUnsafe() < pairing.deadline ? pairing : undefined;
  const grantSummary = (value: ComputerUseGrantSummary) => ({
    ...value,
    caller: copyCaller(value.caller),
    target: copyTarget(value.target),
    activeAction,
  });
  const snapshot = (): ComputerUseSnapshot => ({
    supported,
    unsupportedReason: supported ? null : "Computer Use requires a supported Y3 Code desktop host.",
    enabled,
    hostConnected,
    supportsObserve,
    supportsControl,
    permissions: permissions && { ...permissions },
    pendingRequest: pending
      ? { ...pending.request, caller: copyCaller(pending.request.caller) }
      : null,
    activeGrant: grant ? grantSummary(grant) : null,
    stopPending,
    externalPairing: {
      activeCodeExpiresAt: livePairing()?.expiresAt ?? null,
      activeConnections: Array.from(connections.values(), (connection) => ({ ...connection })),
    },
  });
  const publish = () => PubSub.publishUnsafe(updates, snapshot());

  const getState = Effect.fn("ComputerUseService.getState")(() => Effect.sync(snapshot));

  const readinessError = (forObservation: boolean): ComputerUseError | undefined => {
    if (forObservation && !enabled) return new ComputerUseError({ code: "DISABLED" });
    if (!supported) return new ComputerUseError({ code: "UNSUPPORTED_PLATFORM" });
    if (stopPending) return new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
    if (!hostConnected || (forObservation && !supportsObserve))
      return new ComputerUseError({ code: "UNAVAILABLE_HOST" });
  };

  const callHost = <A>(work: Operation<A>) =>
    work.pipe(
      Effect.mapError(
        (error) =>
          new ComputerUseError({ code: validCode(error.code) ? error.code : "UNAVAILABLE_HOST" }),
      ),
      Effect.catchDefect(() => new ComputerUseError({ code: "UNAVAILABLE_HOST" })),
    );

  const hostCall = Effect.fn("ComputerUseService.hostCall")(function* <A>(
    epoch: number,
    work: () => Operation<A>,
  ) {
    const result = yield* Effect.result(
      callHost(
        Effect.suspend(() =>
          epoch === generation ? work() : new ComputerUseError({ code: "REVOKED_OR_STOPPED" }),
        ),
      ),
    );
    if (epoch !== generation) return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
    if (Result.isFailure(result)) return yield* result.failure;
    return result.success;
  });

  // Transport cancellation must not release a lease while the worker can still deliver input.
  const withLease = Effect.fn("ComputerUseService.withLease")(function* <A>(
    work: (epoch: number) => Operation<A>,
    forObservation = true,
  ) {
    const error = readinessError(forObservation);
    if (error) return yield* error;
    if (lease) return yield* new ComputerUseError({ code: "BUSY_IN_FLIGHT" });
    const owner = Symbol();
    lease = owner;
    const epoch = generation;
    const result = yield* work(epoch).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (lease !== owner) return;
          lease = undefined;
          openingSessionId = undefined;
          if (activeAction !== null) {
            activeAction = null;
            publish();
          }
        }),
      ),
    );
    if (epoch !== generation) return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
    return result;
  }, Effect.uninterruptible);

  const invalidate = Effect.fn("ComputerUseService.invalidate")(function* (
    update: (() => void) | undefined,
    expectedEpoch?: number,
  ) {
    if (expectedEpoch !== undefined && expectedEpoch !== generation)
      return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
    const completion = Deferred.makeUnsafe<void>();
    const previous = barrier;
    barrier = completion;
    const revokedThrough = generation++;
    const epoch = generation;
    update?.();
    const rejected = pending;
    pending = undefined;
    grant = undefined;
    observation = undefined;
    lease = undefined;
    openingSessionId = undefined;
    activeAction = null;
    stopPending = true;
    publish();
    if (rejected)
      yield* Deferred.fail(rejected.reply, new ComputerUseError({ code: "REVOKED_OR_STOPPED" }));
    if (previous) yield* Deferred.await(previous);
    return yield* callHost(Effect.suspend(() => host.stop(revokedThrough))).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          if (generation !== epoch) return;
          stopPending = false;
          publish();
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (barrier === completion) barrier = undefined;
          Deferred.doneUnsafe(completion, Effect.void);
        }),
      ),
    );
  }, Effect.uninterruptible);

  const stop = Effect.fn("ComputerUseService.stop")(function* () {
    yield* invalidate(() => {
      pairing = undefined;
    });
    return snapshot();
  });

  const revoke = Effect.fn("ComputerUseService.revoke")(function* () {
    return yield* stop();
  });

  const setEnabled = Effect.fn("ComputerUseService.setEnabled")(function* (value: boolean) {
    if (!supported) {
      if (value) return yield* new ComputerUseError({ code: "UNSUPPORTED_PLATFORM" });
      return snapshot();
    }
    if (value) {
      if (stopPending) return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
      enabled = true;
      publish();
    } else {
      yield* invalidate(() => {
        enabled = false;
        pairing = undefined;
        connections.clear();
      });
    }
    return snapshot();
  });

  const onHostConnected = Effect.fn("ComputerUseService.onHostConnected")(function* (
    capabilities?: ComputerUseHostCapabilities,
  ) {
    if (!supported) return yield* new ComputerUseError({ code: "UNSUPPORTED_PLATFORM" });
    const canObserve = capabilities?.supportsObserve ?? false;
    const canControl = canObserve && capabilities?.supportsControl === true;
    if (
      hostConnected &&
      !stopPending &&
      supportsObserve === canObserve &&
      supportsControl === canControl
    )
      return snapshot();
    const revision = ++connectionRevision;
    yield* invalidate(() => {
      hostConnected = false;
      supportsObserve = false;
      supportsControl = false;
      permissions = null;
      pairing = undefined;
    });
    if (revision === connectionRevision) {
      hostConnected = true;
      supportsObserve = canObserve;
      supportsControl = canControl;
      publish();
    }
    return snapshot();
  }, Effect.uninterruptible);

  const onHostDisconnected = Effect.fn("ComputerUseService.onHostDisconnected")(function* () {
    yield* invalidate(() => {
      ++connectionRevision;
      hostConnected = false;
      supportsObserve = false;
      supportsControl = false;
      permissions = null;
      pairing = undefined;
      connections.clear();
    });
    return snapshot();
  });

  const checkPermissions = Effect.fn("ComputerUseService.checkPermissions")(function* (
    epoch: number,
  ) {
    const { accessibility, screenRecording, responsibleBundleId, responsiblePid, checkedAt } =
      yield* hostCall(epoch, () => host.checkPermissions());
    if (epoch !== generation) return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
    const changed =
      permissions?.accessibility !== accessibility ||
      permissions.screenRecording !== screenRecording ||
      permissions.responsibleBundleId !== responsibleBundleId ||
      permissions.responsiblePid !== responsiblePid;
    permissions = {
      accessibility,
      screenRecording,
      responsibleBundleId,
      responsiblePid,
      checkedAt,
    };
    if (changed) publish();
    return accessibility && screenRecording;
  });

  const requirePermissions = Effect.fn("ComputerUseService.requirePermissions")(function* (
    epoch: number,
  ) {
    if (!(yield* checkPermissions(epoch)))
      return yield* new ComputerUseError({ code: "PERMISSION_DENIED" });
  });

  const refreshPermissions = Effect.fn("ComputerUseService.refreshPermissions")(function* () {
    return yield* withLease(
      Effect.fnUntraced(function* (epoch) {
        yield* checkPermissions(epoch);
        return snapshot();
      }),
      false,
    );
  });

  const encodeWindow = Schema.encodeEffect(Schema.fromJsonString(ComputerUseTargetWindow));
  const listEligibleWindows = Effect.fn("ComputerUseService.listEligibleWindows")(function* () {
    return yield* withLease(
      Effect.fnUntraced(function* (epoch) {
        yield* requirePermissions(epoch);
        const windows = yield* hostCall(epoch, () => host.listWindows());
        const eligible: ComputerUseTargetWindow[] = [];
        let bytes = 2; // JSON array brackets
        for (const target of windows) {
          if (isDenylisted(target)) continue;
          const candidate = copyTarget({
            ...target,
            title: Array.from(target.title).slice(0, 160).join(""),
            appName: Array.from(target.appName).slice(0, 160).join(""),
          });
          const encoded = yield* encodeWindow(candidate).pipe(
            Effect.mapError(() => new ComputerUseError({ code: "UNAVAILABLE_HOST" })),
          );
          const nextBytes = bytes + (eligible.length > 0 ? 1 : 0) + Buffer.byteLength(encoded);
          // Leave room for the response envelope within Main's 128 KiB control frame.
          if (nextBytes > 48 * 1024) break;
          eligible.push(candidate);
          bytes = nextBytes;
          if (eligible.length === 64) break;
        }
        return eligible;
      }),
    );
  });

  const requireWindow = Effect.fn("ComputerUseService.requireWindow")(function* (
    epoch: number,
    target: ComputerUseTargetWindow,
  ) {
    if (isDenylisted(target)) return yield* new ComputerUseError({ code: "DENYLISTED_TARGET" });
    const windows = yield* hostCall(epoch, () => host.listWindows());
    const matches = windows.filter((candidate) => sameWindow(candidate, target));
    if (matches.some(isDenylisted))
      return yield* new ComputerUseError({ code: "DENYLISTED_TARGET" });
    const match = matches[0];
    if (matches.length !== 1 || !match)
      return yield* new ComputerUseError({ code: "STALE_TARGET" });
    return copyTarget(match);
  });

  const isPaired = (caller: ComputerUseTransportCaller) =>
    caller.isAuthorized?.() !== false &&
    (caller.kind === "native-codey" || connections.has(caller.sessionId));
  const callerError = (caller: ComputerUseCaller) =>
    isPaired(caller) ? undefined : new ComputerUseError({ code: "UNAPPROVED_SESSION" });

  const isAvailableForCaller = Effect.fn("ComputerUseService.isAvailableForCaller")(
    (caller: ComputerUseCaller) => Effect.sync(() => !readinessError(true) && isPaired(caller)),
  );

  const requestAccess = Effect.fn("ComputerUseService.requestAccess")(
    (caller: ComputerUseCaller, input: ComputerUseRequestAccessInput) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const error = readinessError(true) ?? callerError(caller);
          if (error) return yield* error;
          if (!validRequest(input)) return yield* new ComputerUseError({ code: "INVALID_INPUT" });
          const waiting = yield* withLease(
            Effect.fnUntraced(function* (epoch) {
              if (epoch !== generation)
                return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
              const error = callerError(caller);
              if (error) return yield* error;
              if (grant) {
                if (!sameCaller(grant.caller, caller))
                  return yield* new ComputerUseError({ code: "UNAPPROVED_SESSION" });
                if (input.requestedAccessLevel === "control" && grant.accessLevel !== "control")
                  return yield* new ComputerUseError({ code: "INSUFFICIENT_SCOPE" });
                return { grant: grantSummary(grant) } as const;
              }
              if (pending) return yield* new ComputerUseError({ code: "BUSY_IN_FLIGHT" });
              openingSessionId = caller.sessionId;
              yield* requirePermissions(epoch);
              if (epoch !== generation)
                return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
              if (!isPaired(caller))
                return yield* new ComputerUseError({ code: "UNAPPROVED_SESSION" });
              const reply = Deferred.makeUnsafe<ComputerUseGrantSummary, ComputerUseError>();
              const connection = connections.get(caller.sessionId);
              const request: ComputerUseApprovalRequest = {
                requestId: NodeCrypto.randomUUID(),
                caller:
                  caller.kind === "external-stdio" && connection
                    ? {
                        sessionId: caller.sessionId,
                        kind: caller.kind,
                        label: connection.clientName,
                        clientName: connection.clientName,
                      }
                    : copyCaller(caller),
                requestedAccessLevel: input.requestedAccessLevel,
                reason:
                  input.requestedAccessLevel === "control"
                    ? "Requests control of one window."
                    : "Requests to view one window.",
                createdAt: now(),
                disclosureRequired: true,
              };
              pending = { request, reply };
              return { reply } as const;
            }),
          );
          if ("reply" in waiting) publish();
          const approved =
            "grant" in waiting
              ? waiting.grant
              : yield* restore(Deferred.await(waiting.reply)).pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      if (pending?.reply === waiting.reply) {
                        pending = undefined;
                        publish();
                      }
                    }),
                  ),
                );
          if (approved.generation !== generation)
            return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
          return approved;
        }),
      ),
  );

  const approveRequest = Effect.fn("ComputerUseService.approveRequest")(function* (
    input: ComputerUseApproveRequestInput,
  ) {
    return yield* withLease(
      Effect.fnUntraced(function* (epoch) {
        if (epoch !== generation)
          return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
        if (!validApproval(input)) return yield* new ComputerUseError({ code: "INVALID_INPUT" });
        const current = pending;
        if (!current || current.request.requestId !== input.requestId)
          return yield* new ComputerUseError({ code: "UNAPPROVED_SESSION" });
        if (input.accessLevel === "control") {
          if (!supportsControl)
            return yield* new ComputerUseError({ code: "UNSUPPORTED_BACKGROUND_ACTION" });
          if (current.request.requestedAccessLevel === "view")
            return yield* new ComputerUseError({ code: "INSUFFICIENT_SCOPE" });
        }
        yield* requirePermissions(epoch);
        const target = yield* requireWindow(epoch, input.target);
        if (epoch !== generation || pending !== current || !isPaired(current.request.caller))
          return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
        grant = {
          grantId: NodeCrypto.randomUUID(),
          generation: epoch,
          caller: current.request.caller,
          target,
          accessLevel: input.accessLevel,
          grantedAt: now(),
          activeAction: null,
        };
        pending = undefined;
        publish();
        yield* Deferred.succeed(current.reply, grantSummary(grant));
        return snapshot();
      }),
    );
  });

  const denyRequest = Effect.fn("ComputerUseService.denyRequest")(function* (input: {
    readonly requestId: string;
  }) {
    const current = pending;
    if (!current || current.request.requestId !== input.requestId)
      return yield* new ComputerUseError({ code: "UNAPPROVED_SESSION" });
    pending = undefined;
    publish();
    yield* Deferred.fail(current.reply, new ComputerUseError({ code: "UNAPPROVED_TARGET" }));
    return snapshot();
  }, Effect.uninterruptible);

  const withGrant = Effect.fn("ComputerUseService.withGrant")(function* <A>(
    caller: ComputerUseCaller,
    action: ActiveAction,
    work: (current: ComputerUseGrantSummary) => Operation<A>,
  ) {
    const error = readinessError(true) ?? callerError(caller);
    if (error) return yield* error;
    return yield* withLease(
      Effect.fnUntraced(function* (epoch) {
        if (epoch !== generation)
          return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
        if (action !== "getWindowState" && !supportsControl)
          return yield* new ComputerUseError({ code: "UNSUPPORTED_BACKGROUND_ACTION" });
        const current = grant;
        if (!current) return yield* new ComputerUseError({ code: "UNAPPROVED_TARGET" });
        if (!sameCaller(current.caller, caller))
          return yield* new ComputerUseError({ code: "UNAPPROVED_SESSION" });
        if (action !== "getWindowState" && current.accessLevel !== "control")
          return yield* new ComputerUseError({ code: "INSUFFICIENT_SCOPE" });
        activeAction = action;
        publish();
        return yield* work(current).pipe(
          Effect.catchTags({
            ComputerUseError: (error) => {
              if (generation !== current.generation)
                return new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
              if (
                error.code === "STALE_TARGET" ||
                error.code === "DENYLISTED_TARGET" ||
                error.code === "PERMISSION_DENIED" ||
                error.code === "UNAVAILABLE_HOST"
              ) {
                return invalidate(undefined, epoch).pipe(
                  Effect.catchTags({
                    ComputerUseError: (failure) =>
                      failure.code === "REVOKED_OR_STOPPED" ? failure : Effect.void,
                  }),
                  Effect.andThen(error),
                );
              }
              return error;
            },
          }),
        );
      }),
    );
  });

  const observe = Effect.fn("ComputerUseService.observe")(function* (
    current: ComputerUseGrantSummary,
    screenshot: boolean,
  ) {
    const { generation: epoch, target } = current;
    if (epoch !== generation) return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
    observation = undefined;
    yield* requirePermissions(epoch);
    yield* requireWindow(epoch, target);
    const result = yield* hostCall(epoch, () =>
      host.getWindowState({ generation: epoch, target, screenshot }),
    );
    if (!sameWindow(result.target, target))
      return yield* new ComputerUseError({ code: "STALE_TARGET" });
    if (isDenylisted(result.target))
      return yield* new ComputerUseError({ code: "DENYLISTED_TARGET" });
    yield* requireWindow(epoch, target);
    if (epoch !== generation) return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
    const snapshotId = NodeCrypto.randomUUID();
    const refs = new Map<string, ActionRef>();
    const elements: ComputerUseElementSummary[] = [];
    const seenHostRefs = new Set<string>();
    for (const value of result.elements) {
      if (seenHostRefs.has(value.refId))
        return yield* new ComputerUseError({ code: "UNAVAILABLE_HOST" });
      seenHostRefs.add(value.refId);
      const element = redactElement(value, NodeCrypto.randomUUID());
      if (!element) continue;
      refs.set(element.refId, {
        hostRefId: value.refId,
        click: canClick(element),
        type: canEnterText(element),
      });
      elements.push(element);
    }
    observation = { snapshotId, hostSnapshotId: result.snapshotId, refs };
    return {
      snapshotId,
      target: copyTarget(target),
      elements,
      ...(screenshot &&
      result.screenshotBase64 !== undefined &&
      result.screenshotMimeType === "image/png"
        ? {
            screenshotBase64: result.screenshotBase64,
            screenshotMimeType: result.screenshotMimeType,
          }
        : {}),
    };
  });

  const getWindowState = Effect.fn("ComputerUseService.getWindowState")(function* (
    caller: ComputerUseCaller,
    input: ComputerUseGetWindowStateInput,
  ) {
    return yield* withGrant(caller, "getWindowState", (current) =>
      observe(current, input.screenshot === true),
    );
  });

  const act = Effect.fn("ComputerUseService.act")(function* (
    caller: ComputerUseCaller,
    action:
      | { readonly method: "clickControl"; readonly input: ComputerUseClickControlInput }
      | { readonly method: "enterText"; readonly input: ComputerUseEnterTextInput },
  ) {
    return yield* withGrant(
      caller,
      action.method,
      Effect.fnUntraced(function* (current) {
        const { generation: epoch, target } = current;
        if (action.method === "enterText" && !validTextInput(action.input))
          return yield* new ComputerUseError({ code: "INVALID_INPUT" });
        yield* requirePermissions(epoch);
        yield* requireWindow(epoch, target);
        if (epoch !== generation)
          return yield* new ComputerUseError({ code: "REVOKED_OR_STOPPED" });
        const latest = observation;
        const element = latest?.refs.get(action.input.refId);
        if (!latest || latest.snapshotId !== action.input.snapshotId || !element)
          return yield* new ComputerUseError({ code: "STALE_ELEMENT" });
        if (!(action.method === "clickControl" ? element.click : element.type))
          return yield* new ComputerUseError({ code: "UNSUPPORTED_BACKGROUND_ACTION" });
        observation = undefined;
        const params = {
          generation: epoch,
          target,
          snapshotId: latest.hostSnapshotId,
          refId: element.hostRefId,
        };
        const effect = yield* hostCall(epoch, () =>
          action.method === "clickControl"
            ? host.clickControl(params)
            : host.enterText({ ...params, text: action.input.text }),
        );
        if (effect === "unconfirmed") {
          const readback = yield* observe(current, false).pipe(
            Effect.catchTags({
              ComputerUseError: (error) => {
                if (
                  error.code === "UNSUPPORTED_BACKGROUND_ACTION" ||
                  error.code === "STALE_ELEMENT"
                )
                  return Effect.undefined;
                return error;
              },
            }),
          );
          return {
            effect,
            message: readback
              ? "Delivery was not confirmed. Inspect the readback before acting again."
              : "Delivery was not confirmed. Get a fresh window observation before acting again.",
            ...(readback !== undefined ? { readback } : {}),
          };
        }
        return {
          effect,
          message:
            effect === "confirmed"
              ? "The host confirmed delivery."
              : "The host refused the action.",
        };
      }),
    );
  });

  const clickControl = Effect.fn("ComputerUseService.clickControl")(function* (
    caller: ComputerUseCaller,
    input: ComputerUseClickControlInput,
  ) {
    return yield* act(caller, { method: "clickControl", input });
  });
  const enterText = Effect.fn("ComputerUseService.enterText")(function* (
    caller: ComputerUseCaller,
    input: ComputerUseEnterTextInput,
  ) {
    return yield* act(caller, { method: "enterText", input });
  });

  const mintExternalPairing = Effect.fn("ComputerUseService.mintExternalPairing")(function* () {
    const error = readinessError(true);
    if (error) return yield* error;
    const code = NodeCrypto.randomBytes(18).toString("base64url");
    const expiresAt = formatTime(clock.currentTimeMillisUnsafe() + pairingLifetimeMs);
    pairing = {
      hash: digest(code),
      expiresAt,
      deadline: clock.monotonicTimeNanosUnsafe() + BigInt(pairingLifetimeMs) * 1_000_000n,
    };
    publish();
    return {
      code,
      expiresAt,
      commandHint: "Enter the one-time code in the local Computer Use MCP client.",
    };
  });

  const redeemExternalPairing = Effect.fn("ComputerUseService.redeemExternalPairing")(function* (
    code: string,
    clientName: string,
  ) {
    const error = readinessError(true);
    if (error) return yield* error;
    if (!code) return yield* new ComputerUseError({ code: "PAIRING_REQUIRED" });
    const current = livePairing();
    if (
      !current ||
      !/^[A-Za-z0-9_-]{24}$/u.test(code) ||
      !NodeCrypto.timingSafeEqual(digest(code), current.hash)
    )
      return yield* new ComputerUseError({ code: "PAIRING_INVALID" });
    const name = clientName.trim();
    if (!name || name.length > 128 || /[\p{Cc}\p{Cf}]/u.test(name))
      return yield* new ComputerUseError({ code: "INVALID_INPUT" });
    pairing = undefined;
    const sessionId = NodeCrypto.randomUUID();
    connections.set(sessionId, { sessionId, clientName: name, connectedAt: now() });
    publish();
    return { sessionId, kind: "external-stdio" as const, label: name, clientName: name };
  });

  const revokeSession = Effect.fn("ComputerUseService.revokeSession")(function* (
    sessionId: string,
  ) {
    if (
      openingSessionId === sessionId ||
      grant?.caller.sessionId === sessionId ||
      pending?.request.caller.sessionId === sessionId
    ) {
      yield* invalidate(() => {
        connections.delete(sessionId);
      });
    } else if (connections.delete(sessionId)) {
      publish();
    }
    return snapshot();
  }, Effect.uninterruptible);
  const disconnectExternalSession = Effect.fn("ComputerUseService.disconnectExternalSession")(
    function* (sessionId: string) {
      if (!connections.has(sessionId)) return snapshot();
      return yield* revokeSession(sessionId);
    },
  );

  return ComputerUseService.of({
    getState,
    stateChanges: Stream.fromPubSub(updates),
    setEnabled,
    refreshPermissions,
    listEligibleWindows,
    approveRequest,
    denyRequest,
    stop,
    revoke,
    revokeSession,
    onHostConnected,
    onHostDisconnected,
    isObservationAvailable: Effect.sync(() => !readinessError(true)),
    isAvailableForCaller,
    requestAccess,
    getWindowState,
    clickControl,
    enterText,
    mintExternalPairing,
    redeemExternalPairing,
    disconnectExternalSession,
  });
});

export const layer = Layer.effect(ComputerUseService, make());
