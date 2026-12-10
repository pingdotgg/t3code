// @effect-diagnostics anyUnknownInErrorContext:off - Cloudflare.RpcWorker exposes framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Daytona from "@alchemy.run/daytona";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  EnvironmentWakeRpcs,
  type EnvironmentWakeTarget,
  SANDBOX_BOOT_STATUS_PATH,
  type SandboxAccountRequest,
  type SandboxEnsureErrorReason,
  type SandboxEnsureRequest,
  SandboxEnsureRpcError,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Alchemy from "alchemy";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";

import { signSandboxBackupToken } from "./sandboxBackup.ts";
import {
  buildServerAnswersProbeArgv,
  buildT3ConnectGrantArgv,
  decodeSandboxBootPhase,
  planaSandboxInput,
} from "./sandboxBlueprint.ts";

/** Covers the server's link proof, the relay's link and its tunnel provisioning. */
const LINK_TIMEOUT = Duration.seconds(45);
/**
 * A new sandbox's server migrates its database for a few seconds after Daytona reports it
 * running.
 */
const SERVER_ANSWER_TIMEOUT = Duration.seconds(20);

class DaytonaWakeError extends Schema.TaggedError<DaytonaWakeError>()("DaytonaWakeError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * Alchemy `Cloudflare.RpcWorker` declaration for `EnvironmentWakeRpcs`; `infra/plana` deploys it
 * with `SandboxWakeWorker.make(...)`. The relay reaches the Worker by the name `SandboxWake`
 * with NDJSON serialization.
 */
export class SandboxWakeWorker extends Cloudflare.RpcWorker<SandboxWakeWorker>()("SandboxWake", {
  schema: EnvironmentWakeRpcs,
}) {}

const MAX_DELETE_SEARCH_PAGES = 20;

export interface DaytonaWakeHandlersOptions {
  readonly client: Daytona.CreateSandboxClient;
  readonly runtimeContext: Alchemy.BaseRuntimeContext;
  readonly deleteBackup: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<void, { readonly message: string }, Alchemy.RuntimeContext>;
  readonly provisioning?:
    | {
        readonly relayUrl: string;
        readonly env?: Readonly<Record<string, string>>;
        readonly requireBackup?: boolean | undefined;
        readonly backup?: {
          readonly key: Redacted.Redacted<string>;
          readonly getCredentialsUrl: Effect.Effect<
            string | undefined,
            never,
            Alchemy.RuntimeContext
          >;
        };
      }
    | undefined;
}

const isRpcError = Schema.is(SandboxEnsureRpcError);

/** Implements `EnvironmentWakeRpcs` directly against a Daytona `CreateSandboxClient` and R2 backup deletion. */
export const makeDaytonaWakeHandlers = (options: DaytonaWakeHandlersOptions) => {
  const { client, runtimeContext, deleteBackup, provisioning } = options;

  // The relay gets the reason only; the provider's own error text stays in this Worker's log.
  const failedFor =
    (environmentId: EnvironmentId, reason: SandboxEnsureErrorReason) =>
    (cause: unknown): Effect.Effect<never, SandboxEnsureRpcError> =>
      isRpcError(cause)
        ? Effect.fail(cause)
        : Effect.logWarning("Sandbox request failed", { environmentId, reason, cause }).pipe(
            Effect.andThen(Effect.fail(new SandboxEnsureRpcError({ environmentId, reason }))),
          );

  const provideRuntime = <A, E>(
    effect: Effect.Effect<A, E, Alchemy.RuntimeContext>,
  ): Effect.Effect<A, E> => Effect.provideService(effect, Alchemy.RuntimeContext, runtimeContext);

  const isGoneSandboxStatus = (status: string | undefined): boolean =>
    status === "deleted" || status === "lost";

  const TRANSITIONAL_SETTLE_MAX_POLLS = 20;
  const TRANSITIONAL_SETTLE_DELAY = Duration.millis(500);

  const getOrCreate = Effect.fn("DaytonaWake.getOrCreate")(function* (input: {
    readonly userId: string;
    readonly environmentId: EnvironmentId;
    readonly orgId?: string | undefined;
  }) {
    if (input.orgId === undefined) {
      // Linked sandboxes already exist in Daytona and can be woken without re-specifying orgId.
      let found = yield* client.find(input.environmentId);
      if (found === undefined) {
        return yield* new DaytonaWakeError({
          message: `Missing orgId for sandbox '${input.environmentId}' provisioning`,
        });
      }
      // Wait for transitional pausing/stopping states to settle before calling resume/start,
      // otherwise waitUntilRunning waits for "running" without ever triggering a wake.
      for (
        let poll = 0;
        (found.status === "pausing" || found.status === "stopping") &&
        poll < TRANSITIONAL_SETTLE_MAX_POLLS;
        poll += 1
      ) {
        yield* Effect.sleep(TRANSITIONAL_SETTLE_DELAY);
        const next = yield* client.find(input.environmentId);
        if (next === undefined) {
          return yield* new DaytonaWakeError({
            message: `Daytona sandbox '${input.environmentId}' disappeared while ${found.status}`,
          });
        }
        found = next;
      }
      if (found.status === "paused") {
        yield* found.sandbox
          .resumeSandbox()
          .pipe(Effect.catchTags({ Conflict: () => Effect.void }));
        return yield* client.waitUntilRunning(found.sandbox.sandboxId);
      }
      if (found.status === "stopped") {
        yield* found.sandbox.startSandbox().pipe(Effect.catchTags({ Conflict: () => Effect.void }));
        return yield* client.waitUntilRunning(found.sandbox.sandboxId);
      }
      if (found.status !== "running") {
        return yield* client.waitUntilRunning(found.sandbox.sandboxId);
      }
      return found.sandbox;
    }

    if (provisioning === undefined) {
      return yield* new DaytonaWakeError({ message: "Provisioning is disabled" });
    }

    let backupInput: { readonly credentialsUrl: string; readonly token: string } | undefined;
    if (provisioning.backup !== undefined) {
      const credentialsUrl = yield* provisioning.backup.getCredentialsUrl;
      if (credentialsUrl !== undefined) {
        backupInput = {
          credentialsUrl,
          token: yield* signSandboxBackupToken(provisioning.backup.key, input.environmentId),
        };
      } else {
        yield* Effect.logWarning("PlanaPolicyApi has no URL, so new sandboxes are not backed up");
      }
    }

    if (backupInput === undefined && provisioning.requireBackup === true) {
      return yield* new DaytonaWakeError({
        message:
          "PLANA_SANDBOX_BACKUP_KEY and backup credentials URL are required to provision sandboxes in prod",
      });
    }

    return yield* client.getOrCreate(
      input.environmentId,
      planaSandboxInput({
        environmentId: input.environmentId,
        ownerUserId: input.userId,
        orgId: input.orgId,
        relayUrl: provisioning.relayUrl,
        ...(provisioning.env === undefined ? {} : { extraEnv: provisioning.env }),
        ...(backupInput === undefined ? {} : { backup: backupInput }),
      }),
    );
  });

  const linkSandbox = Effect.fn("DaytonaWake.link")(function* (
    sandbox: Daytona.ScopedDaytonaSandbox,
    environmentId: EnvironmentId,
    linkGrant: string,
  ) {
    yield* sandbox
      .waitUntilReady(
        { command: buildServerAnswersProbeArgv({ environmentId }) },
        { timeout: SERVER_ANSWER_TIMEOUT },
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new DaytonaWakeError({
              message: `Sandbox '${sandbox.sandboxId}' server did not answer within ${Duration.format(SERVER_ANSWER_TIMEOUT)}`,
              cause,
            }),
        ),
      );
    const linked = yield* sandbox.exec(buildT3ConnectGrantArgv({ environmentId, linkGrant }), {
      timeout: LINK_TIMEOUT,
    });
    if (linked.exitCode !== 0) {
      return yield* new DaytonaWakeError({
        message: `t3 connect --grant exited with code ${linked.exitCode}`,
        cause: linked.stderr.trim(),
      });
    }
  });

  return EnvironmentWakeRpcs.toLayer({
    retainIdleTunnel: Effect.fn("SandboxWakeWorker.retainIdleTunnel")(function* (
      target: EnvironmentWakeTarget,
    ) {
      if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) {
        return false;
      }
      const found = yield* client.find(target.environmentId).pipe(
        provideRuntime,
        Effect.orElseSucceed(() => undefined),
      );
      return found !== undefined && !isGoneSandboxStatus(found.status);
    }),

    ensureSandbox: Effect.fn("SandboxWakeWorker.ensureSandbox")(function* (
      request: SandboxEnsureRequest,
    ) {
      if (provisioning === undefined) {
        return { status: "unavailable" as const };
      }
      const environmentId = sandboxEnvironmentIdForUser(request.userId);
      const sandbox = yield* getOrCreate({
        userId: request.userId,
        environmentId,
        orgId: request.orgId,
      }).pipe(provideRuntime, Effect.catch(failedFor(environmentId, "ensure_failed")));
      if (request.linked) {
        return { status: "ready" as const, environmentId };
      }
      yield* linkSandbox(sandbox, environmentId, request.linkGrant).pipe(
        provideRuntime,
        Effect.catch(failedFor(environmentId, "link_failed")),
      );
      return { status: "starting" as const, environmentId };
    }),

    restartSandbox: Effect.fn("SandboxWakeWorker.restartSandbox")(function* (
      request: SandboxAccountRequest,
    ) {
      const environmentId = sandboxEnvironmentIdForUser(request.userId);
      if (provisioning === undefined) {
        return yield* new SandboxEnsureRpcError({ environmentId, reason: "restart_failed" });
      }
      yield* Effect.gen(function* () {
        const found = yield* client.find(environmentId);
        if (found === undefined) {
          return yield* new DaytonaWakeError({
            message: `Daytona sandbox '${environmentId}' was not found`,
          });
        }
        yield* found.sandbox.restartSandbox();
        yield* client.waitUntilRunning(found.sandbox.sandboxId);
      }).pipe(provideRuntime, Effect.catch(failedFor(environmentId, "restart_failed")));
    }),

    deleteSandbox: Effect.fn("SandboxWakeWorker.deleteSandbox")(function* (
      request: SandboxAccountRequest,
    ) {
      const environmentId = sandboxEnvironmentIdForUser(request.userId);
      const findLiveMatches = Effect.fnUntraced(function* () {
        const liveIds: Array<string> = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = yield* client.search({
            labels: { name: environmentId },
            ...(cursor === undefined ? {} : { cursor }),
          });
          for (const sandbox of page.sandboxes) {
            if (
              (sandbox.name === undefined || sandbox.name === environmentId) &&
              !isGoneSandboxStatus(sandbox.status)
            ) {
              liveIds.push(sandbox.id);
            }
          }
          cursor = page.next_cursor ?? undefined;
          pages += 1;
        } while (cursor !== undefined && pages < MAX_DELETE_SEARCH_PAGES);
        return { liveIds, truncated: cursor !== undefined };
      });

      yield* Effect.gen(function* () {
        // Daytona names are not unique; paginate and remove every live sandbox carrying
        // getOrCreate's name label, ignoring already-terminal deleted/lost rows from Daytona's
        // lagging search index.
        const initial = yield* findLiveMatches();
        yield* Effect.forEach(initial.liveIds, (sandboxId) => client.delete(sandboxId), {
          discard: true,
        });
        if (initial.truncated) {
          return yield* new SandboxEnsureRpcError({
            environmentId,
            reason: "delete_pending",
          });
        }
        if (initial.liveIds.length > 0) {
          // Daytona deletion is asynchronous; let the account-deletion sweep retry until it finishes.
          const remaining = yield* findLiveMatches();
          if (remaining.liveIds.length > 0 || remaining.truncated) {
            return yield* new SandboxEnsureRpcError({
              environmentId,
              reason: "delete_pending",
            });
          }
        }
        yield* deleteBackup(environmentId);
      }).pipe(provideRuntime, Effect.catch(failedFor(environmentId, "delete_failed")));
    }),

    keepSandboxAwake: Effect.fn("SandboxWakeWorker.keepSandboxAwake")(function* (
      request: SandboxAccountRequest,
    ) {
      if (provisioning === undefined) return;
      const environmentId = sandboxEnvironmentIdForUser(request.userId);
      yield* Effect.gen(function* () {
        const found = yield* client.find(environmentId);
        if (found?.status !== "running") return;
        yield* found.sandbox.resetSandboxIdleTimer();
      }).pipe(provideRuntime, Effect.catch(failedFor(environmentId, "keep_awake_failed")));
    }),

    probeBootPhase: Effect.fn("SandboxWakeWorker.probeBootPhase")(function* (
      request: SandboxAccountRequest,
    ) {
      if (provisioning === undefined) return null;
      const environmentId = sandboxEnvironmentIdForUser(request.userId);
      return yield* Effect.gen(function* () {
        const found = yield* client.find(environmentId);
        if (found?.status !== "running") return null;
        const text = yield* found.sandbox.files
          .readText(SANDBOX_BOOT_STATUS_PATH)
          .pipe(Effect.option);
        return Option.isSome(text) ? decodeSandboxBootPhase(text.value) : null;
      }).pipe(
        provideRuntime,
        Effect.orElseSucceed(() => null),
      );
    }),
  });
};

/**
 * Builds the `RpcServer.toHttpEffect` handler expected by `SandboxWakeWorker.make(...)`.
 * Every client of the Worker must use NDJSON too.
 */
export const makeSandboxWakeHttpEffect = RpcServer.toHttpEffect(EnvironmentWakeRpcs).pipe(
  Effect.provide(RpcSerialization.layerNdjson),
);
