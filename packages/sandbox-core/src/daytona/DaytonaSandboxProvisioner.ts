import type * as Daytona from "@alchemy.run/daytona";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { signSandboxBackupToken } from "../bootstrap/sandboxBackup.ts";
import { buildBootPhaseProbeArgv, decodeSandboxBootPhase } from "../bootstrap/sandboxBootStatus.ts";
import {
  buildServerAnswersProbeArgv,
  buildT3ConnectGrantArgv,
  planaSandboxInput,
} from "../bootstrap/sandboxBlueprint.ts";
import {
  EnvironmentSandboxRegistry,
  EnvironmentSandboxRegistryError,
  type RunningSandbox,
  SandboxDeleter,
  SandboxDeletionPending,
  SandboxProvisioner,
} from "../wake/SandboxWakeWorker.ts";

export class DaytonaLinkError extends Schema.TaggedError<DaytonaLinkError>()("DaytonaLinkError", {
  sandboxId: Schema.String,
  detail: Schema.optionalKey(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const suffix = this.detail ? `: ${this.detail}` : "";
    return `Daytona sandbox '${this.sandboxId}' could not link to its account${suffix}`;
  }
}

export class DaytonaSandboxOrgRequired extends Schema.TaggedError<DaytonaSandboxOrgRequired>()(
  "DaytonaSandboxOrgRequired",
  {
    environmentId: Schema.String,
  },
) {
  override get message(): string {
    return `Missing orgId for sandbox '${this.environmentId}' provisioning`;
  }
}

export class DaytonaSandboxNotFound extends Schema.TaggedError<DaytonaSandboxNotFound>()(
  "DaytonaSandboxNotFound",
  {
    environmentId: Schema.String,
  },
) {
  override get message(): string {
    return `Daytona sandbox '${this.environmentId}' was not found`;
  }
}

/** Covers the server's link proof, the relay's link and its tunnel provisioning. */
const LINK_TIMEOUT = Duration.seconds(45);
/**
 * A new sandbox's server migrates its database for a few seconds after Daytona reports it
 * running.
 */
const SERVER_ANSWER_TIMEOUT = Duration.seconds(20);

/** One Daytona project's `CreateSandbox` binding, and the Worker it runs in. */
export interface DaytonaSandboxes {
  readonly client: Daytona.CreateSandboxClient;
  readonly runtimeContext: Alchemy.BaseRuntimeContext;
}

/** Deletes all matching sandboxes before their retained backups, including on retries. */
export const layerDeleter = (
  { client, runtimeContext }: DaytonaSandboxes,
  deleteBackup: (environmentId: EnvironmentId) => Effect.Effect<void, Error>,
) =>
  Layer.succeed(
    SandboxDeleter,
    SandboxDeleter.of({
      delete: Effect.fn("DaytonaSandboxProvisioner.delete")(function* (input) {
        // Daytona names are not unique; remove every sandbox carrying getOrCreate's name label.
        const page = yield* client
          .search({ labels: { name: input.environmentId } })
          .pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
        yield* Effect.forEach(
          page.sandboxes,
          (sandbox) =>
            client
              .delete(sandbox.id)
              .pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext)),
          { discard: true },
        );
        if (page.sandboxes.length > 0) {
          // Daytona deletion is asynchronous; let the account-deletion sweep retry until it finishes.
          const remaining = yield* client
            .search({ labels: { name: input.environmentId } })
            .pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));
          if (remaining.sandboxes.length > 0) {
            return yield* new SandboxDeletionPending();
          }
        }
        yield* deleteBackup(input.environmentId);
      }),
    }),
  );

/**
 * Links a running sandbox with `t3 connect --grant` once its server answers. The sandbox's image
 * runs `t3` on every boot with the env set at create, and the command links that server.
 */
const linkable = (
  sandbox: Daytona.ScopedDaytonaSandbox,
  environmentId: EnvironmentId,
  provide: <A, E>(effect: Effect.Effect<A, E, Alchemy.RuntimeContext>) => Effect.Effect<A, E>,
): RunningSandbox => ({
  link: Effect.fn("DaytonaSandboxProvisioner.link")(function* (linkGrant: string) {
    yield* provide(
      sandbox.waitUntilReady(
        { command: buildServerAnswersProbeArgv({ environmentId }) },
        { timeout: SERVER_ANSWER_TIMEOUT },
      ),
    ).pipe(
      Effect.mapError(
        () =>
          new DaytonaLinkError({
            sandboxId: sandbox.sandboxId,
            detail: `its server did not answer within ${Duration.format(SERVER_ANSWER_TIMEOUT)}`,
          }),
      ),
    );
    // The command inherits the sandbox's env, which names the relay; `--base-dir` finds the
    // running server's state even without it.
    const linked = yield* provide(
      sandbox.exec(buildT3ConnectGrantArgv({ environmentId, linkGrant }), {
        timeout: LINK_TIMEOUT,
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new DaytonaLinkError({
            sandboxId: sandbox.sandboxId,
            detail: "t3 connect --grant did not finish",
            cause,
          }),
      ),
    );
    if (linked.exitCode !== 0) {
      return yield* new DaytonaLinkError({
        sandboxId: sandbox.sandboxId,
        detail: `t3 connect --grant exited with code ${linked.exitCode}`,
        cause: linked.stderr.trim(),
      });
    }
  }),
});

/**
 * `SandboxProvisioner` for one Daytona project: every account gets the sandbox named after its
 * environment id, from the binding's base image. `env` joins the sandbox's env at create, which
 * every process in it inherits. Daytona keeps a sandbox's env for its lifetime, so a changed value
 * reaches only sandboxes created after it.
 */
export const layerProvisioner = (options: {
  readonly sandboxes: DaytonaSandboxes;
  /** Optional fallback org id when a caller omits `orgId` (e.g. legacy wake calls or tests). */
  readonly orgId?: string;
  readonly relayUrl: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Per-sandbox env resolver (e.g. org-scoped policy URL + HMAC read token). */
  readonly resolveOrgEnv?: (input: {
    readonly orgId: string;
    readonly userId: string;
  }) => Effect.Effect<Readonly<Record<string, string>>>;
  /** Backs every new sandbox up through the credentials Worker at `credentialsUrl`. */
  readonly backup?: { readonly credentialsUrl: string; readonly key: Redacted.Redacted<string> };
}) => {
  const { client, runtimeContext } = options.sandboxes;
  const { backup, resolveOrgEnv } = options;
  const provide = <A, E>(effect: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
    Effect.provideService(effect, Alchemy.RuntimeContext, runtimeContext);
  const getOrCreate = Effect.fn("DaytonaSandboxProvisioner.getOrCreate")(function* (input: {
    readonly userId: string;
    readonly environmentId: EnvironmentId;
    readonly orgId?: string | undefined;
  }) {
    const resolvedOrgId = input.orgId ?? options.orgId;
    if (resolvedOrgId === undefined) {
      // Linked sandboxes already exist in Daytona and can be woken without re-specifying orgId.
      const found = yield* provide(client.find(input.environmentId));
      if (found === undefined) {
        return yield* new DaytonaSandboxOrgRequired({ environmentId: input.environmentId });
      }
      if (found.status !== "running") {
        yield* provide(found.sandbox.startSandbox()).pipe(
          Effect.catchTags({ Conflict: () => Effect.void }),
        );
        return yield* provide(client.waitUntilRunning(found.sandbox.sandboxId));
      }
      return found.sandbox;
    }
    const orgEnv =
      resolveOrgEnv === undefined
        ? undefined
        : yield* resolveOrgEnv({ orgId: resolvedOrgId, userId: input.userId });
    const extraEnv =
      options.env === undefined && orgEnv === undefined ? undefined : { ...options.env, ...orgEnv };
    const backupEnv =
      backup === undefined
        ? undefined
        : {
            credentialsUrl: backup.credentialsUrl,
            token: yield* signSandboxBackupToken(backup.key, input.environmentId),
          };
    return yield* provide(
      client.getOrCreate(
        input.environmentId,
        planaSandboxInput({
          environmentId: input.environmentId,
          ownerUserId: input.userId,
          orgId: resolvedOrgId,
          relayUrl: options.relayUrl,
          ...(extraEnv === undefined ? {} : { extraEnv }),
          ...(backupEnv === undefined ? {} : { backup: backupEnv }),
        }),
      ),
    );
  });

  return Layer.succeed(
    SandboxProvisioner,
    SandboxProvisioner.of({
      ensure: Effect.fn("DaytonaSandboxProvisioner.ensure")(function* (input) {
        const sandbox = yield* getOrCreate(input);
        return linkable(sandbox, input.environmentId, provide);
      }),
      // A restart passes through `stopped`, which `waitUntilRunning` waits out without starting it.
      restart: Effect.fn("DaytonaSandboxProvisioner.restart")(function* (input) {
        const found = yield* provide(client.find(input.environmentId));
        if (found === undefined) {
          return yield* new DaytonaSandboxNotFound({ environmentId: input.environmentId });
        }
        yield* provide(found.sandbox.restartSandbox());
        yield* provide(client.waitUntilRunning(found.sandbox.sandboxId));
      }),
      // Only Daytona's API and toolbox count as activity, not the server's turns or its tunnel.
      keepAwake: Effect.fn("DaytonaSandboxProvisioner.keepAwake")(function* (input) {
        const found = yield* provide(client.find(input.environmentId));
        if (found?.status !== "running") return;
        yield* provide(found.sandbox.resetSandboxIdleTimer());
      }),
      probeBootPhase: Effect.fn("DaytonaSandboxProvisioner.probeBootPhase")(function* (input) {
        const found = yield* provide(client.find(input.environmentId));
        if (found?.status !== "running") return null;
        const result = yield* provide(
          found.sandbox.exec(buildBootPhaseProbeArgv(), { timeout: Duration.seconds(5) }),
        ).pipe(Effect.option);
        if (result._tag === "None" || result.value.exitCode !== 0) return null;
        return decodeSandboxBootPhase(result.value.stdout);
      }),
    }),
  );
};

/**
 * Whether an account's sandbox exists, by the name `getOrCreate` gave it, without waking it. The
 * name is the environment id derived from the account, so no mapping is stored.
 */
export const layerRegistry = ({ client, runtimeContext }: DaytonaSandboxes) =>
  Layer.succeed(
    EnvironmentSandboxRegistry,
    EnvironmentSandboxRegistry.of({
      hasSandbox: Effect.fn("DaytonaSandboxProvisioner.hasSandbox")(function* (target) {
        const found = yield* client.find(target.environmentId).pipe(
          Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
          Effect.mapError(
            (cause) =>
              new EnvironmentSandboxRegistryError({ environmentId: target.environmentId, cause }),
          ),
        );
        return found !== undefined;
      }),
    }),
  );
