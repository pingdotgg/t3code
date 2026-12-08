import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  PLANA_SHARED_MOUNT_PATH,
  buildArchilMountArgv,
  buildPlanaDaytonaCreateRequest,
  buildSandboxContainerEnv,
  buildT3ConnectRequestArgv,
  buildT3ConnectRequestStatusArgv,
  buildT3ServerArgv,
  buildT3ServerCheckArgv,
  decodeConnectRequestOutput,
  sandboxStateBaseDir,
  type ArchilDiskMountConfig,
  type SandboxContainerEnvInput,
} from "../bootstrap/sandboxBlueprint.ts";
import { SandboxProvisioner } from "../wake/SandboxWakeWorker.ts";
import * as DaytonaV2SandboxPool from "./DaytonaV2SandboxPool.ts";

export const DaytonaV2BootstrapStep = Schema.Literals([
  "resolve_sandbox",
  "create_dirs",
  "write_environment_id",
  "mount_archil",
  "start_t3",
  "connect_request",
]);
export type DaytonaV2BootstrapStep = typeof DaytonaV2BootstrapStep.Type;

export class DaytonaV2BootstrapError extends Schema.TaggedError<DaytonaV2BootstrapError>()(
  "DaytonaV2BootstrapError",
  {
    step: DaytonaV2BootstrapStep,
    providerInstanceId: Schema.String,
    externalId: Schema.String,
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const suffix = this.detail ? `: ${this.detail}` : "";
    return `Daytona v2 sandbox '${this.externalId}' bootstrap failed at '${this.step}'${suffix}`;
  }
}

const CONNECT_REQUEST_TIMEOUT = Duration.seconds(30);

export interface DaytonaV2SandboxTarget {
  readonly providerInstanceId: string;
  readonly externalId: string;
}

export interface DaytonaV2SandboxServeRequest extends SandboxContainerEnvInput {
  readonly target: DaytonaV2SandboxTarget;
  readonly archil?: ArchilDiskMountConfig;
  readonly archilMountTimeoutMs?: number;
  /**
   * A verified address of the sandbox's account. Unless the sandbox is linked or about to be, it
   * asks to join that account with `t3 connect --for`, once per request.
   */
  readonly requestLinkFor?: string;
}

/** A `t3 connect --for` request that waits for the account to approve it. */
export interface DaytonaV2SandboxApproval {
  readonly requestId: string;
  readonly code: string;
}

export interface DaytonaV2SandboxServeResult {
  readonly environmentId: EnvironmentId;
  readonly externalId: string;
  readonly archilMounted: boolean;
  /** `null` without `requestLinkFor`, or when the sandbox needs no approval. */
  readonly approval: DaytonaV2SandboxApproval | null;
}

/**
 * Daytona-native bootstrapper built on Alchemy's `DaytonaV2.CreateSandboxClient`: starts `t3`
 * unless it runs (also after a stop and start, reusing persisted `userdata/secrets`), and files
 * the sandbox's `t3 connect --for` request. The server links once the account approves it.
 */
export class DaytonaV2SandboxBootstrap extends Context.Service<
  DaytonaV2SandboxBootstrap,
  {
    readonly bootstrapAndServe: (
      input: DaytonaV2SandboxServeRequest,
    ) => Effect.Effect<DaytonaV2SandboxServeResult, DaytonaV2BootstrapError>;
  }
>()("@t3tools/sandbox-core/daytona/DaytonaV2SandboxBootstrap") {}

/**
 * What a `t3 connect` call printed: a request waiting for approval, `null` when the sandbox is
 * linked or approved, or `"no_request"` when it has no live request.
 */
const approvalFrom = (result: {
  readonly exitCode: number;
  readonly stdout: string;
}): DaytonaV2SandboxApproval | null | "no_request" => {
  if (result.exitCode !== 0) return "no_request";
  const output = decodeConnectRequestOutput(result.stdout);
  if (Option.isNone(output)) return "no_request";
  switch (output.value.status) {
    case "already_linked":
    case "approved":
    case "linked":
      return null;
    case "pending":
      return { requestId: output.value.requestId, code: output.value.code };
    default:
      return "no_request";
  }
};

const makeBootstrap = Effect.gen(function* () {
  const pool = yield* DaytonaV2SandboxPool.DaytonaV2SandboxPool;

  const resolveSandboxHandle = Effect.fnUntraced(function* (target: DaytonaV2SandboxTarget) {
    const { providerInstanceId, externalId } = target;
    const { client, runtimeContext } = yield* pool.resolve(providerInstanceId).pipe(
      Effect.mapError(
        (cause) =>
          new DaytonaV2BootstrapError({
            step: "resolve_sandbox",
            providerInstanceId,
            externalId,
            cause,
          }),
      ),
    );
    const sandbox = yield* client.get(externalId).pipe(
      Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
      Effect.mapError(
        (cause) =>
          new DaytonaV2BootstrapError({
            step: "resolve_sandbox",
            providerInstanceId,
            externalId,
            cause,
          }),
      ),
    );
    if (sandbox === undefined) {
      return yield* new DaytonaV2BootstrapError({
        step: "resolve_sandbox",
        providerInstanceId,
        externalId,
        detail: "sandbox not found",
      });
    }
    return { sandbox, runtimeContext };
  });

  const prepareDirsAndMountArchil = Effect.fnUntraced(function* (input: {
    readonly target: DaytonaV2SandboxTarget;
    readonly sandbox: DaytonaV2.ScopedDaytonaV2Sandbox;
    readonly runtimeContext: Alchemy.BaseRuntimeContext;
    readonly environmentId: EnvironmentId;
    readonly localStateRoot?: string;
    readonly sharedMountPath?: string;
    readonly archil?: ArchilDiskMountConfig;
    readonly archilMountTimeoutMs?: number;
  }) {
    const { providerInstanceId, externalId } = input.target;
    const run = <A, E>(
      step: DaytonaV2BootstrapStep,
      eff: Effect.Effect<A, E, Alchemy.RuntimeContext>,
    ) =>
      eff.pipe(
        Effect.provideService(Alchemy.RuntimeContext, input.runtimeContext),
        Effect.mapError(
          (cause) =>
            new DaytonaV2BootstrapError({
              step,
              providerInstanceId,
              externalId,
              cause,
            }),
        ),
      );

    const stateDir = `${sandboxStateBaseDir(input.environmentId, input.localStateRoot)}/userdata`;
    const mountPath = input.archil?.mountPath ?? input.sharedMountPath ?? PLANA_SHARED_MOUNT_PATH;

    yield* run(
      "create_dirs",
      Effect.all([input.sandbox.files.makeDir(stateDir), input.sandbox.files.makeDir(mountPath)]),
    );

    // `t3` adopts this id instead of generating one, so it links under the provisioned id.
    const environmentIdPath = `${stateDir}/environment-id`;
    const persistedEnvironmentId = yield* run(
      "write_environment_id",
      input.sandbox.files.readText(environmentIdPath).pipe(
        Effect.map((text) => text.trim()),
        Effect.catchTags({ FileNotFound: () => Effect.succeed("") }),
      ),
    );
    if (persistedEnvironmentId === "") {
      yield* run(
        "write_environment_id",
        input.sandbox.files.write(environmentIdPath, `${input.environmentId}\n`),
      );
    } else if (persistedEnvironmentId !== input.environmentId) {
      return yield* new DaytonaV2BootstrapError({
        step: "write_environment_id",
        providerInstanceId,
        externalId,
        detail: `${environmentIdPath} holds environment id '${persistedEnvironmentId}', expected '${input.environmentId}'`,
      });
    }

    if (input.archil === undefined) {
      return { mountPath, archilMounted: false };
    }

    const mountCheck = yield* run(
      "mount_archil",
      input.sandbox.exec(["mountpoint", "-q", mountPath]),
    );
    if (mountCheck.exitCode === 0) {
      return { mountPath, archilMounted: true };
    }

    const mountArgv = buildArchilMountArgv({ ...input.archil, mountPath });
    const mountResult = yield* run(
      "mount_archil",
      input.sandbox.exec(mountArgv, {
        env: {
          ARCHIL_MOUNT_TOKEN: Redacted.value(input.archil.mountToken),
        },
        timeout: Duration.millis(input.archilMountTimeoutMs ?? 30_000),
      }),
    );
    if (mountResult.exitCode !== 0) {
      return yield* new DaytonaV2BootstrapError({
        step: "mount_archil",
        providerInstanceId,
        externalId,
        detail: `archil mount exited with code ${mountResult.exitCode}`,
      });
    }
    return { mountPath, archilMounted: true };
  });

  return DaytonaV2SandboxBootstrap.of({
    bootstrapAndServe: Effect.fn("DaytonaV2SandboxBootstrap.bootstrapAndServe")(function* (input) {
      const { providerInstanceId, externalId } = input.target;
      const { sandbox, runtimeContext } = yield* resolveSandboxHandle(input.target);
      const { mountPath, archilMounted } = yield* prepareDirsAndMountArchil({
        target: input.target,
        sandbox,
        runtimeContext,
        environmentId: input.environmentId,
        ...(input.localStateRoot === undefined ? {} : { localStateRoot: input.localStateRoot }),
        ...(input.sharedMountPath === undefined ? {} : { sharedMountPath: input.sharedMountPath }),
        ...(input.archil === undefined ? {} : { archil: input.archil }),
        ...(input.archilMountTimeoutMs === undefined
          ? {}
          : { archilMountTimeoutMs: input.archilMountTimeoutMs }),
      });
      const run = <A, E>(
        step: DaytonaV2BootstrapStep,
        eff: Effect.Effect<A, E, Alchemy.RuntimeContext>,
      ) =>
        eff.pipe(
          Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
          Effect.mapError(
            (cause) => new DaytonaV2BootstrapError({ step, providerInstanceId, externalId, cause }),
          ),
        );
      const env = buildSandboxContainerEnv({ ...input, sharedMountPath: mountPath });
      const processInput = {
        environmentId: input.environmentId,
        ...(input.port === undefined ? {} : { port: input.port }),
        ...(input.localStateRoot === undefined ? {} : { localStateRoot: input.localStateRoot }),
      };

      // A second server on the same state dir exits on its own, so a race here starts no
      // duplicate. Closing the scope detaches from the process, which keeps running.
      const running = yield* run("start_t3", sandbox.exec(buildT3ServerCheckArgv(processInput)));
      if (running.exitCode !== 0) {
        yield* run(
          "start_t3",
          Effect.scoped(sandbox.start(buildT3ServerArgv(processInput), { env })),
        );
      }

      const base = { environmentId: input.environmentId, externalId, archilMounted };
      if (input.requestLinkFor === undefined) {
        return { ...base, approval: null };
      }
      const connect = (argv: readonly [string, ...Array<string>]) =>
        run("connect_request", sandbox.exec(argv, { env, timeout: CONNECT_REQUEST_TIMEOUT }));

      // Fails while the sandbox has no request yet.
      const saved = approvalFrom(yield* connect(buildT3ConnectRequestStatusArgv(processInput)));
      if (saved !== "no_request") {
        return { ...base, approval: saved };
      }
      const requested = yield* connect(
        buildT3ConnectRequestArgv({ ...processInput, email: input.requestLinkFor }),
      );
      const approval = approvalFrom(requested);
      if (approval === "no_request") {
        return yield* new DaytonaV2BootstrapError({
          step: "connect_request",
          providerInstanceId,
          externalId,
          detail: `t3 connect --for exited with code ${requested.exitCode}: ${requested.stderr.trim()}`,
        });
      }
      return { ...base, approval };
    }),
  });
});

export const layer = Layer.effect(DaytonaV2SandboxBootstrap, makeBootstrap);

/**
 * `SandboxProvisioner` for one Daytona project: every account gets a sandbox there.
 * `processEnv` reaches only the `t3` processes, not the sandbox's own env.
 */
export const layerProvisioner = (options: {
  readonly providerInstanceId: string;
  readonly orgId: string;
  readonly relayUrl: string;
  readonly image?: string;
  readonly processEnv?: Readonly<Record<string, string>>;
}) =>
  Layer.effect(
    SandboxProvisioner,
    Effect.gen(function* () {
      const bootstrap = yield* DaytonaV2SandboxBootstrap;
      return SandboxProvisioner.of({
        createRequest: ({ userId, environmentId }) =>
          buildPlanaDaytonaCreateRequest({
            providerInstanceId: options.providerInstanceId,
            ownerUserId: userId,
            environmentId,
            orgId: options.orgId,
            relayUrl: options.relayUrl,
            ...(options.image === undefined ? {} : { image: options.image }),
          }),
        serve: Effect.fn("SandboxProvisioner.serve")(function* ({
          environmentId,
          ref,
          requestLinkFor,
        }) {
          const served = yield* bootstrap.bootstrapAndServe({
            target: ref,
            environmentId,
            orgId: options.orgId,
            relayUrl: options.relayUrl,
            ...(requestLinkFor === undefined ? {} : { requestLinkFor }),
            ...(options.processEnv === undefined ? {} : { extraEnv: options.processEnv }),
          });
          return served.approval;
        }),
      });
    }),
  );
