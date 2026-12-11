import { makeEnvironmentHttpApiClient } from "@t3tools/client-runtime/rpc";
import type { SandboxBootPhase, SandboxEnsureResult } from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as EnvironmentConnector from "./EnvironmentConnector.ts";
import type * as EnvironmentWakeClient from "./EnvironmentWakeClient.ts";

/**
 * Where an account's sandbox stands for a caller. `ready`: its server answers on the endpoint the
 * relay's link names. `starting`: a wake is still under way. `failed`: the wake ended without a
 * server; the next call starts another.
 */
export type SandboxReadiness =
  | { readonly status: "ready" }
  | { readonly status: "starting" }
  | {
      readonly status: "failed";
      readonly reason: "wake_failed" | "timed_out" | "backup_restore_failed";
    };

export interface SandboxWakeTarget {
  readonly userId: string;
  readonly environmentId: string;
  /** The endpoint of the relay's link for the sandbox. */
  readonly httpBaseUrl: string;
}

/**
 * Result of a single-flight unlinked sandbox ensure inside the per-account Durable Object.
 * Serialized across the DO RPC boundary as a plain tagged object.
 */
export type SandboxUnlinkedEnsureResult =
  | SandboxEnsureResult
  | { readonly status: "failed"; readonly reason: EnvironmentWakeClient.SandboxEnsureErrorReason };

/** Wakes or ensures an account's sandbox. All callers for one account share one DO instance. */
export class SandboxWake extends Context.Service<
  SandboxWake,
  {
    /** Joins the account's wake, or starts one, and waits up to `wait` for how it ends. */
    readonly awaitReady: (
      target: SandboxWakeTarget,
      wait: Duration.Duration,
    ) => Effect.Effect<SandboxReadiness>;
    /** Single-flights an unlinked sandbox creation/link for one account inside its DO. */
    readonly ensureUnlinked: (request: {
      readonly userId: string;
      readonly orgId: string;
      readonly linkGrant: string;
    }) => Effect.Effect<SandboxEnsureResult, EnvironmentWakeClient.SandboxEnsureError>;
    /** Persists the user's currently selected organization id for policy resolution. */
    readonly setSelectedOrgId?: (userId: string, orgId: string) => Effect.Effect<void>;
    /** Clears cached readiness and restart cooldown state for an account (e.g. on deletion). */
    readonly clear: (userId: string) => Effect.Effect<void>;
  }
>()("t3code-relay/environments/SandboxWake") {}

/**
 * Leaves the credential mint room inside the relay's 9 s request deadline. The wake goes on after
 * a connect stops waiting, and the client's next connect joins it.
 */
const CONNECT_WAKE_WAIT = Duration.seconds(6);

/**
 * Holds a connect to the account's own sandbox until it wakes, failing with the connector's own
 * errors so clients read a timeout as "still waking". Other environments never sleep.
 */
export const beforeConnect = Effect.fn("relay.sandbox_wake.before_connect")(function* (
  wake: SandboxWake["Service"],
  target: SandboxWakeTarget,
) {
  if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) return;
  const readiness = yield* wake.awaitReady(target, CONNECT_WAKE_WAIT);
  yield* Effect.annotateCurrentSpan({ "relay.sandbox_wake.status": readiness.status });
  if (
    readiness.status === "failed" &&
    (readiness.reason === "wake_failed" || readiness.reason === "backup_restore_failed")
  ) {
    return yield* new EnvironmentConnector.EnvironmentMintRequestFailed({
      environmentId: target.environmentId,
      operation: "connect",
      cause: readiness,
      endpointFailure: "tunnel_down",
    });
  }
  if (readiness.status !== "ready") {
    return yield* new EnvironmentConnector.EnvironmentMintRequestTimedOut({
      environmentId: target.environmentId,
      timeoutMs: Duration.toMillis(CONNECT_WAKE_WAIT),
    });
  }
});

/** A relay without a sandbox wake Worker has nothing to wake. */
export const layerNoop = Layer.succeed(
  SandboxWake,
  SandboxWake.of({
    awaitReady: Effect.fn("SandboxWake.awaitReady")(() =>
      Effect.succeed<SandboxReadiness>({ status: "ready" }),
    ),
    ensureUnlinked: Effect.fn("SandboxWake.ensureUnlinked")(() =>
      Effect.succeed<SandboxEnsureResult>({ status: "unavailable" }),
    ),
    setSelectedOrgId: Effect.fn("SandboxWake.setSelectedOrgId")(() => Effect.void),
    clear: Effect.fn("SandboxWake.clear")(() => Effect.void),
  }),
);

export class SandboxWakeStepFailed extends Schema.TaggedError<SandboxWakeStepFailed>()(
  "SandboxWakeStepFailed",
  { step: Schema.Literals(["run", "restart"]), cause: Schema.Defect() },
) {}

/** Result of probing the sandbox's public descriptor at the link's endpoint. */
export type SandboxServerProbe = "ready" | "not_ready" | "mismatch";

export interface SandboxWakeOperations<R> {
  /** Brings the sandbox to running: resumes, starts or creates it. */
  readonly run: (userId: string) => Effect.Effect<void, SandboxWakeStepFailed, R>;
  /** Creates and links an unlinked sandbox with a single-use grant. */
  readonly ensureUnlinked: (
    userId: string,
    orgId: string,
    linkGrant: string,
  ) => Effect.Effect<SandboxEnsureResult, EnvironmentWakeClient.SandboxEnsureError, R>;
  /** Reboots a running sandbox, which reruns its server. */
  readonly restart: (userId: string) => Effect.Effect<void, SandboxWakeStepFailed, R>;
  /** One check of whether the sandbox's server answers for the expected environment. */
  readonly serverAnswers: (
    target: SandboxWakeTarget,
  ) => Effect.Effect<SandboxServerProbe, never, R>;
  /** Optional boot-phase probe over Daytona exec; lets wake avoid rebooting mid-restore. */
  readonly probeBootPhase?: (userId: string) => Effect.Effect<SandboxBootPhase | null, never, R>;
  /**
   * Epoch millis of the last restart that has not yet brought the server back. Kept durably with
   * a bounded cooldown (`RESTART_COOLDOWN`) so a server that stays down is not restarted on every
   * wake, while a post-restart timeout or DO eviction never disables restarts permanently.
   */
  readonly restartAttemptedAt: {
    readonly get: Effect.Effect<number | undefined, never, R>;
    readonly set: (atMillis: number | undefined) => Effect.Effect<void, never, R>;
  };
  /** Runs a wake past the call that started it. */
  readonly background: (effect: Effect.Effect<void, never, R>) => Effect.Effect<void, never, R>;
}

/**
 * How long a wake waits for the server once Daytona reports the sandbox running, before and after
 * its one restart. A stopped sandbox reboots in about 4 s and its server listens about 10 s later.
 */
export const SERVER_ANSWER_TIMEOUT = Duration.seconds(30);
/** Extra wait budget when the sandbox reports an active backup restore (`restoring`). */
export const RESTORE_WAIT_EXTENSION = Duration.seconds(60);
/** Maximum age of a `restoring` heartbeat before it is considered stuck. */
const RESTORE_HEARTBEAT_FRESHNESS_MS = 60_000;
/** Bounded cooldown before a sandbox whose server stayed down after a restart may restart again. */
export const RESTART_COOLDOWN = Duration.minutes(15);
const SERVER_PROBE_INTERVAL = Duration.millis(250);
const SERVER_PROBE_TIMEOUT = Duration.seconds(5);
// A client's retry often lands just after the wake it was waiting on. Far below the idle pause.
const READY_KEPT = Duration.seconds(10);

const STARTING: SandboxReadiness = { status: "starting" };
const READY: SandboxReadiness = { status: "ready" };
const failed = (
  reason: "wake_failed" | "timed_out" | "backup_restore_failed",
): SandboxReadiness => ({
  status: "failed",
  reason,
});

/** One account's wakes. A Durable Object per account holds it, so concurrent calls share a wake. */
export const makeSandboxWaker = <R>(operations: SandboxWakeOperations<R>) => {
  let inflight: Deferred.Deferred<SandboxReadiness> | undefined;
  let inflightUnlinked: Deferred.Deferred<SandboxUnlinkedEnsureResult> | undefined;
  let readyCache: { readonly httpBaseUrl: string; readonly untilMillis: number } | undefined;

  const untilServerAnswers = (
    target: SandboxWakeTarget,
    timeout: Duration.Duration = SERVER_ANSWER_TIMEOUT,
  ) =>
    operations.serverAnswers(target).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(SERVER_PROBE_INTERVAL),
        until: (probe) => probe !== "not_ready",
      }),
      Effect.timeoutOption(timeout),
      Effect.map(Option.getOrElse((): SandboxServerProbe => "not_ready")),
    );

  const isTerminalBootFailure = (boot: SandboxBootPhase | null | undefined): boolean =>
    boot?.phase === "failed" &&
    (boot.reason === "backup_restore_failed" || boot.reason === "backup_credentials_failed");

  const isFreshRestore = (boot: SandboxBootPhase | null | undefined, nowMs: number): boolean =>
    boot?.phase === "restoring" && nowMs - boot.updatedAtMs < RESTORE_HEARTBEAT_FRESHNESS_MS;

  const wake = Effect.fnUntraced(function* (target: SandboxWakeTarget) {
    const lastRestartAt = yield* operations.restartAttemptedAt.get;
    const answered = operations.restartAttemptedAt.set(undefined).pipe(Effect.as(READY));
    const ran = yield* Effect.result(operations.run(target.userId));
    if (Result.isFailure(ran)) {
      yield* Effect.logWarning("Sandbox wake failed", { cause: ran.failure.cause });
      return failed("wake_failed");
    }
    const initialProbe = yield* untilServerAnswers(target);
    if (initialProbe === "ready") {
      return lastRestartAt !== undefined ? yield* answered : READY;
    }
    if (initialProbe === "mismatch") {
      yield* Effect.logWarning(
        "Sandbox endpoint answered for a different environment; skipping restart",
        { environmentId: target.environmentId },
      );
      return failed("wake_failed");
    }
    if (operations.probeBootPhase !== undefined) {
      const boot = yield* operations.probeBootPhase(target.userId);
      if (isTerminalBootFailure(boot)) {
        yield* Effect.logWarning("Sandbox boot reported terminal backup failure", {
          reason: boot?.phase === "failed" ? boot.reason : undefined,
          detail: boot?.phase === "failed" ? boot.detail : undefined,
        });
        return failed("backup_restore_failed");
      }
      const nowMs = yield* Clock.currentTimeMillis;
      if (isFreshRestore(boot, nowMs)) {
        // Never reboot mid-restore: extend the wait budget so backup restoration can finish.
        const restoreProbe = yield* untilServerAnswers(target, RESTORE_WAIT_EXTENSION);
        if (restoreProbe === "ready") {
          return lastRestartAt !== undefined ? yield* answered : READY;
        }
        if (restoreProbe === "mismatch") {
          yield* Effect.logWarning(
            "Sandbox endpoint answered for a different environment; skipping restart",
            { environmentId: target.environmentId },
          );
          return failed("wake_failed");
        }
        const postRestoreBoot = yield* operations.probeBootPhase(target.userId);
        if (isTerminalBootFailure(postRestoreBoot)) {
          return failed("backup_restore_failed");
        }
        // If restore is still actively heartbeating, time out this poll without restarting the container.
        if (isFreshRestore(postRestoreBoot, yield* Clock.currentTimeMillis)) {
          return failed("timed_out");
        }
      }
    }
    const now = yield* Clock.currentTimeMillis;
    if (lastRestartAt !== undefined && now - lastRestartAt < Duration.toMillis(RESTART_COOLDOWN)) {
      return failed("timed_out");
    }
    yield* Effect.logWarning("Sandbox server did not answer; restarting the sandbox");
    yield* operations.restartAttemptedAt.set(now);
    const restarted = yield* Effect.result(operations.restart(target.userId));
    if (Result.isFailure(restarted)) {
      yield* Effect.logWarning("Sandbox restart failed", { cause: restarted.failure.cause });
      // The restart never ran, so the next wake may try it again.
      yield* operations.restartAttemptedAt.set(undefined);
      return failed("wake_failed");
    }
    const postRestartProbe = yield* untilServerAnswers(target);
    if (postRestartProbe === "ready") return yield* answered;
    if (postRestartProbe === "mismatch") {
      yield* Effect.logWarning(
        "Sandbox endpoint answered for a different environment after restart",
        { environmentId: target.environmentId },
      );
      return failed("wake_failed");
    }
    return failed("timed_out");
  });

  const startWake = Effect.fnUntraced(function* (target: SandboxWakeTarget) {
    const started = Deferred.makeUnsafe<SandboxReadiness>();
    inflight = started;
    // Cleared before the result is published, so a call after it starts a fresh wake.
    const release = Effect.sync(() => {
      if (inflight === started) inflight = undefined;
    });
    yield* Effect.suspend(() =>
      operations.background(
        wake(target).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Sandbox wake crashed", { cause }).pipe(
              Effect.as(failed("wake_failed")),
            ),
          ),
          Effect.tap((readiness) =>
            readiness.status === "ready"
              ? Clock.currentTimeMillis.pipe(
                  Effect.map((now) => {
                    readyCache = {
                      httpBaseUrl: target.httpBaseUrl,
                      untilMillis: now + Duration.toMillis(READY_KEPT),
                    };
                  }),
                )
              : Effect.void,
          ),
          Effect.tap(() => release),
          Effect.flatMap((readiness) => Deferred.succeed(started, readiness)),
          Effect.ensuring(release),
          Effect.asVoid,
        ),
      ),
    ).pipe(
      Effect.onExit((exit) =>
        exit._tag === "Failure"
          ? release.pipe(Effect.andThen(Deferred.succeed(started, failed("wake_failed"))))
          : Effect.void,
      ),
    );
    return started;
  }, Effect.uninterruptible);

  const startUnlinkedEnsure = Effect.fnUntraced(function* (
    userId: string,
    orgId: string,
    linkGrant: string,
  ) {
    const started = Deferred.makeUnsafe<SandboxUnlinkedEnsureResult>();
    inflightUnlinked = started;
    const release = Effect.sync(() => {
      if (inflightUnlinked === started) inflightUnlinked = undefined;
    });
    yield* Effect.suspend(() =>
      operations.background(
        operations.ensureUnlinked(userId, orgId, linkGrant).pipe(
          Effect.catch((error) =>
            Effect.succeed<SandboxUnlinkedEnsureResult>({
              status: "failed",
              reason: error.reason,
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logError("Unlinked sandbox ensure crashed", { cause }).pipe(
              Effect.as<SandboxUnlinkedEnsureResult>({
                status: "failed",
                reason: "ensure_failed",
              }),
            ),
          ),
          Effect.tap(() => release),
          Effect.flatMap((result) => Deferred.succeed(started, result)),
          Effect.ensuring(release),
          Effect.asVoid,
        ),
      ),
    ).pipe(
      Effect.onExit((exit) =>
        exit._tag === "Failure"
          ? release.pipe(
              Effect.andThen(
                Deferred.succeed(started, { status: "failed", reason: "ensure_failed" }),
              ),
            )
          : Effect.void,
      ),
    );
    return started;
  }, Effect.uninterruptible);

  const awaitReady = Effect.fnUntraced(function* (
    target: SandboxWakeTarget,
    wait: Duration.Duration,
  ) {
    if (
      readyCache !== undefined &&
      readyCache.httpBaseUrl === target.httpBaseUrl &&
      (yield* Clock.currentTimeMillis) < readyCache.untilMillis
    ) {
      return READY;
    }
    const wakeResult = inflight ?? (yield* startWake(target));
    return yield* Deferred.await(wakeResult).pipe(
      Effect.timeoutOption(wait),
      Effect.map(Option.getOrElse(() => STARTING)),
    );
  });

  const ensureUnlinked = Effect.fnUntraced(function* (
    userId: string,
    orgId: string,
    linkGrant: string,
  ) {
    const ensureResult = inflightUnlinked ?? (yield* startUnlinkedEnsure(userId, orgId, linkGrant));
    return yield* Deferred.await(ensureResult);
  });

  const clear = Effect.fnUntraced(function* () {
    readyCache = undefined;
    yield* operations.restartAttemptedAt.set(undefined);
  });

  return { awaitReady, ensureUnlinked, clear };
};

/** The server answers when its public descriptor names the sandbox's environment. */
export const serverAnswers = (target: SandboxWakeTarget) =>
  makeEnvironmentHttpApiClient(target.httpBaseUrl).pipe(
    Effect.flatMap((client) => client.metadata.descriptor()),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.timeoutOption(SERVER_PROBE_TIMEOUT),
    Effect.map(
      Option.match({
        onNone: (): SandboxServerProbe => "not_ready",
        onSome: (descriptor): SandboxServerProbe =>
          descriptor.environmentId === target.environmentId ? "ready" : "mismatch",
      }),
    ),
    Effect.orElseSucceed((): SandboxServerProbe => "not_ready"),
  );
