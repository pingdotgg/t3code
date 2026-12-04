import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  PLANA_SHARED_MOUNT_PATH,
  buildArchilMountArgv,
  buildPlanaDaytonaCreateRequest,
  buildSandboxContainerEnv,
  buildT3ConnectLinkArgv,
  buildT3LinkThenServeArgv,
  buildT3LinkThenServeCheckArgv,
  buildT3LinkThenServeLockArgv,
  buildT3ServerArgv,
  isConnectLinkAuthorizedWithoutPrompt,
  linkThenServePromptPath,
  parseConnectLinkPrompt,
  sandboxStateBaseDir,
  type ArchilDiskMountConfig,
  type ConnectLinkPrompt,
  type SandboxContainerEnvInput,
} from "../bootstrap/sandboxBlueprint.ts";
import { SandboxProvisioner } from "../wake/SandboxWakeWorker.ts";
import * as DaytonaV2SandboxPool from "./DaytonaV2SandboxPool.ts";

export const DaytonaV2BootstrapStep = Schema.Literals([
  "resolve_sandbox",
  "create_dirs",
  "write_environment_id",
  "mount_archil",
  "connect_link",
  "start_t3",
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

const isDaytonaV2BootstrapError = Schema.is(DaytonaV2BootstrapError);

/**
 * What a running link-then-serve process told its first caller, kept in the sandbox for later
 * calls: its approval prompt, or neither field when it was authorized without one.
 */
const StoredLinkPrompt = Schema.Struct({
  createdAtMs: Schema.Number,
  linkProcessId: Schema.String,
  verificationUri: Schema.optional(Schema.String),
  userCode: Schema.optional(Schema.String),
});
const StoredLinkPromptJson = Schema.fromJsonString(StoredLinkPrompt);
const decodeStoredLinkPrompt = Schema.decodeUnknownOption(StoredLinkPromptJson);
const encodeStoredLinkPrompt = Schema.encodeEffect(StoredLinkPromptJson);

/**
 * A device code lasts 10 minutes. Past this age a process that is still not linked is replaced,
 * so an account that removed its link gets a new code instead of the old one forever.
 */
const STORED_LINK_PROMPT_MAX_AGE_MS = 15 * 60_000;

const LINK_LOCK_BUSY_DETAIL = "another call is starting the link process";
/** A call holds the lock for the prompt wait (15 s by default) plus a few sandbox calls. */
const LINK_LOCK_WAIT_SECONDS = 30;

export interface DaytonaV2SandboxTarget {
  readonly providerInstanceId: string;
  readonly externalId: string;
}

export interface DaytonaV2SandboxLinkRequest extends SandboxContainerEnvInput {
  readonly target: DaytonaV2SandboxTarget;
  readonly archil?: ArchilDiskMountConfig;
  readonly archilMountTimeoutMs?: number;
  readonly linkPromptTimeoutMs?: number;
  /**
   * Run link and server as one process: after the account approves, the link process becomes the
   * server. A call while that process is alive returns its prompt again and starts nothing, so a
   * caller can poll; a dead or expired one is replaced.
   */
  readonly thenServe?: {
    /** The only account whose approval may start the server. */
    readonly ownerUserId: string;
    /**
     * The relay holds this sandbox's link, so a live process is the server: it is left alone
     * however old it is, and only a dead one is started again.
     */
    readonly linked?: boolean;
  };
}

interface DaytonaV2SandboxLinkBase {
  readonly environmentId: EnvironmentId;
  readonly externalId: string;
  readonly archilMounted: boolean;
}

/**
 * `needs_approval`: the link process waits for its device code to be approved. `authorized`
 * (only with `thenServe`): the sandbox already held a credential, so no code was shown and the
 * process is the server or about to become it.
 */
export type DaytonaV2SandboxLinkResult =
  | (DaytonaV2SandboxLinkBase &
      ConnectLinkPrompt & {
        readonly status: "needs_approval";
        readonly linkProcessId: string;
      })
  | (DaytonaV2SandboxLinkBase & { readonly status: "authorized" });

export interface DaytonaV2StartT3Request extends SandboxContainerEnvInput {
  readonly target: DaytonaV2SandboxTarget;
  readonly archil?: ArchilDiskMountConfig;
  readonly archilMountTimeoutMs?: number;
}

export interface DaytonaV2StartT3Result {
  readonly environmentId: EnvironmentId;
  readonly externalId: string;
  readonly t3ProcessId: string;
  readonly archilMounted: boolean;
}

/**
 * Daytona-native bootstrapper built on Alchemy's `DaytonaV2.CreateSandboxClient`:
 * runs `t3 connect link --headless` for initial Clerk device-auth linking, and starts `t3`
 * after approval or on cold stop/start recovery (reusing persisted `userdata/secrets`).
 */
export class DaytonaV2SandboxBootstrap extends Context.Service<
  DaytonaV2SandboxBootstrap,
  {
    readonly bootstrapAndStartLink: (
      input: DaytonaV2SandboxLinkRequest,
    ) => Effect.Effect<DaytonaV2SandboxLinkResult, DaytonaV2BootstrapError>;
    readonly startT3Server: (
      input: DaytonaV2StartT3Request,
    ) => Effect.Effect<DaytonaV2StartT3Result, DaytonaV2BootstrapError>;
  }
>()("@t3tools/sandbox-core/daytona/DaytonaV2SandboxBootstrap") {}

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
    bootstrapAndStartLink: Effect.fn("DaytonaV2SandboxBootstrap.bootstrapAndStartLink")(
      function* (input) {
        const { providerInstanceId, externalId } = input.target;
        const { sandbox, runtimeContext } = yield* resolveSandboxHandle(input.target);
        const { mountPath, archilMounted } = yield* prepareDirsAndMountArchil({
          target: input.target,
          sandbox,
          runtimeContext,
          environmentId: input.environmentId,
          ...(input.localStateRoot === undefined ? {} : { localStateRoot: input.localStateRoot }),
          ...(input.sharedMountPath === undefined
            ? {}
            : { sharedMountPath: input.sharedMountPath }),
          ...(input.archil === undefined ? {} : { archil: input.archil }),
          ...(input.archilMountTimeoutMs === undefined
            ? {}
            : { archilMountTimeoutMs: input.archilMountTimeoutMs }),
        });

        const promptTimeoutMs = input.linkPromptTimeoutMs ?? 15_000;
        const decoder = new TextDecoder();
        const processInput = {
          environmentId: input.environmentId,
          ...(input.port === undefined ? {} : { port: input.port }),
          ...(input.localStateRoot === undefined ? {} : { localStateRoot: input.localStateRoot }),
        };
        const runLinkStep = <A, E>(eff: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
          eff.pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.mapError(
              (cause) =>
                new DaytonaV2BootstrapError({
                  step: "connect_link",
                  providerInstanceId,
                  externalId,
                  cause,
                }),
            ),
          );

        const base = { environmentId: input.environmentId, externalId, archilMounted };
        const thenServe = input.thenServe;

        const startLink = Effect.gen(function* () {
          if (thenServe) {
            const alive = yield* runLinkStep(
              sandbox.exec(buildT3LinkThenServeCheckArgv(processInput)),
            );
            if (alive.exitCode === 0) {
              if (thenServe.linked) {
                return { ...base, status: "authorized" as const };
              }
              const stored = yield* runLinkStep(
                sandbox.files
                  .readText(linkThenServePromptPath(processInput))
                  .pipe(
                    Effect.map(decodeStoredLinkPrompt),
                    Effect.catchTags({ FileNotFound: () => Effect.succeedNone }),
                  ),
              );
              const now = yield* Clock.currentTimeMillis;
              if (
                Option.isSome(stored) &&
                now - stored.value.createdAtMs < STORED_LINK_PROMPT_MAX_AGE_MS
              ) {
                const { linkProcessId, verificationUri, userCode } = stored.value;
                return verificationUri === undefined || userCode === undefined
                  ? { ...base, status: "authorized" as const }
                  : {
                      ...base,
                      status: "needs_approval" as const,
                      linkProcessId,
                      verificationUri,
                      userCode,
                    };
              }
            }
            yield* runLinkStep(
              sandbox.exec(buildT3LinkThenServeCheckArgv({ ...processInput, stop: true })),
            );
          }

          // On success, closing the scope detaches from the stream while the process keeps
          // running. On failure the process is killed so a retry does not race it.
          const { linkProcessId, prompt } = yield* Effect.scoped(
            Effect.gen(function* () {
              const proc = yield* sandbox.start(
                thenServe
                  ? buildT3LinkThenServeArgv({
                      ...processInput,
                      ownerUserId: thenServe.ownerUserId,
                    })
                  : buildT3ConnectLinkArgv(processInput),
                {
                  env: {
                    ...buildSandboxContainerEnv({
                      ...input,
                      sharedMountPath: mountPath,
                    }),
                  },
                },
              );
              yield* Effect.addFinalizer((exit) =>
                Exit.isFailure(exit) ? Effect.ignore(proc.kill()) : Effect.void,
              );

              let accumulated = "";
              const parsedOption = yield* proc.output.pipe(
                Stream.map((chunk) => {
                  accumulated += decoder.decode(chunk.data, { stream: true });
                  // With a credential already in the state dir the CLI prints no prompt and the
                  // process goes straight on to serve.
                  return (
                    parseConnectLinkPrompt(accumulated) ??
                    (thenServe && isConnectLinkAuthorizedWithoutPrompt(accumulated)
                      ? ("authorized" as const)
                      : undefined)
                  );
                }),
                Stream.filter(
                  (outcome): outcome is ConnectLinkPrompt | "authorized" => outcome !== undefined,
                ),
                Stream.runHead,
                Effect.timeoutOption(Duration.millis(promptTimeoutMs)),
              );

              if (Option.isNone(parsedOption)) {
                return yield* new DaytonaV2BootstrapError({
                  step: "connect_link",
                  providerInstanceId,
                  externalId,
                  detail: `timed out after ${promptTimeoutMs}ms waiting for t3 connect link approval URL`,
                });
              }
              if (Option.isNone(parsedOption.value)) {
                return yield* new DaytonaV2BootstrapError({
                  step: "connect_link",
                  providerInstanceId,
                  externalId,
                  detail: "t3 connect link exited before emitting a device-authorization URL",
                });
              }

              const outcome = parsedOption.value.value;
              return { linkProcessId: proc.id, prompt: outcome === "authorized" ? null : outcome };
            }).pipe(
              Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
              Effect.mapError((cause) =>
                isDaytonaV2BootstrapError(cause)
                  ? cause
                  : new DaytonaV2BootstrapError({
                      step: "connect_link",
                      providerInstanceId,
                      externalId,
                      cause,
                    }),
              ),
            ),
          );

          if (thenServe) {
            const createdAtMs = yield* Clock.currentTimeMillis;
            yield* runLinkStep(
              encodeStoredLinkPrompt({ createdAtMs, linkProcessId, ...prompt }).pipe(
                Effect.flatMap((json) =>
                  sandbox.files.write(linkThenServePromptPath(processInput), json),
                ),
              ),
            );
          }

          return prompt === null
            ? { ...base, status: "authorized" as const }
            : { ...base, status: "needs_approval" as const, linkProcessId, ...prompt };
        });

        if (!thenServe) {
          return yield* startLink;
        }
        // One call at a time checks, starts and records the process. Without the lock two calls
        // could both find none running, and each would stop the other's.
        const takeLock = runLinkStep(sandbox.exec(buildT3LinkThenServeLockArgv(processInput))).pipe(
          Effect.filterOrFail(
            (taken) => taken.exitCode === 0,
            () =>
              new DaytonaV2BootstrapError({
                step: "connect_link",
                providerInstanceId,
                externalId,
                detail: LINK_LOCK_BUSY_DETAIL,
              }),
          ),
          Effect.retry({
            times: LINK_LOCK_WAIT_SECONDS,
            schedule: Schedule.spaced(Duration.seconds(1)),
            while: (error) => error.detail === LINK_LOCK_BUSY_DETAIL,
          }),
        );
        return yield* Effect.acquireUseRelease(
          takeLock,
          () => startLink,
          () =>
            Effect.ignore(
              runLinkStep(
                sandbox.exec(buildT3LinkThenServeLockArgv({ ...processInput, release: true })),
              ),
            ),
        );
      },
    ),

    startT3Server: Effect.fn("DaytonaV2SandboxBootstrap.startT3Server")(function* (input) {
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

      const t3ProcessId = yield* Effect.scoped(
        sandbox
          .start(
            buildT3ServerArgv({
              environmentId: input.environmentId,
              ...(input.port === undefined ? {} : { port: input.port }),
              ...(input.localStateRoot === undefined
                ? {}
                : { localStateRoot: input.localStateRoot }),
            }),
            {
              env: {
                ...buildSandboxContainerEnv({
                  ...input,
                  sharedMountPath: mountPath,
                }),
              },
            },
          )
          .pipe(
            Effect.map((proc) => proc.id),
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.mapError(
              (cause) =>
                new DaytonaV2BootstrapError({
                  step: "start_t3",
                  providerInstanceId,
                  externalId,
                  cause,
                }),
            ),
          ),
      );

      return {
        environmentId: input.environmentId,
        externalId,
        t3ProcessId,
        archilMounted,
      };
    }),
  });
});

export const layer = Layer.effect(DaytonaV2SandboxBootstrap, makeBootstrap);

/**
 * `SandboxProvisioner` for one Daytona project: every account gets a sandbox there, linked by a
 * link-then-serve process. `processEnv` reaches only that process, not the sandbox's own env.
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
        startLink: Effect.fn("SandboxProvisioner.startLink")(
          ({ userId, environmentId, ref, linked }) =>
            bootstrap.bootstrapAndStartLink({
              target: ref,
              environmentId,
              orgId: options.orgId,
              relayUrl: options.relayUrl,
              thenServe: { ownerUserId: userId, linked },
              ...(options.processEnv === undefined ? {} : { extraEnv: options.processEnv }),
            }),
        ),
      });
    }),
  );
