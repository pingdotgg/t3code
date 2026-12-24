import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as EffectAcpErrors from "effect-acp/errors";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { EmpryoSettings } from "../settings.ts";
import {
  applyEmpryoModelSelection,
  EMPRYO_APPROVALS_CONFIG_ID,
  empryoApprovalsForPolicy,
  empryoPermissionDisposition,
  makeEmpryoAcpRuntime,
  normalizeEmpryoToolCall,
  requireEmpryoApprovals,
} from "./acpSupport.ts";
import { EMPRYO_DRIVER_KIND, EmpryoProviderCapabilities } from "./constants.ts";

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

export interface EmpryoAdapterOptions {
  readonly instanceId: Parameters<typeof makeAcpAdapter>[0]["instanceId"];
  readonly settings: EmpryoSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly defaultModel: (cwd: string) => Effect.Effect<string | undefined>;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
  readonly makeRuntime?: (
    input: AcpAdapterRuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
}

function makeEmpryoAcpAdapterFlavor(options: EmpryoAdapterOptions): AcpAdapterFlavor {
  const makeRuntime =
    options.makeRuntime ??
    (({ runtimePolicy: _runtimePolicy, processEnvironment, ...input }: AcpAdapterRuntimeInput) =>
      makeEmpryoAcpRuntime({
        ...input,
        settings: options.settings,
        environment: { ...options.environment, ...processEnvironment },
      }));
  const runtimeCwds = new WeakMap<AcpSessionRuntime.AcpSessionRuntime["Service"], string>();
  return {
    driver: EMPRYO_DRIVER_KIND,
    runtimeHarness: "Empryo",
    capabilities: EmpryoProviderCapabilities,
    deferMcpTools: "proxy",
    makeRuntime: (input) =>
      makeRuntime(input).pipe(
        Effect.tap((runtime) => Effect.sync(() => runtimeCwds.set(runtime, input.cwd))),
      ),
    applyModelSelection: Effect.fn("EmpryoAdapter.applyModelSelection")(function* ({
      runtime,
      modelSelection,
    }) {
      yield* requireEmpryoApprovals(runtime);
      const cwd = runtimeCwds.get(runtime);
      return yield* applyEmpryoModelSelection(
        runtime,
        modelSelection,
        cwd === undefined ? Effect.undefined : options.defaultModel(cwd),
      );
    }),
    ownedModelOptionIds: [EMPRYO_APPROVALS_CONFIG_ID],
    sessionConfigForPolicy: (policy) => [
      { id: EMPRYO_APPROVALS_CONFIG_ID, value: empryoApprovalsForPolicy(policy) },
    ],
    permissionDisposition: empryoPermissionDisposition,
    normalizeToolCall: normalizeEmpryoToolCall,
    promptFailure: (cause) =>
      isAcpRequestError(cause)
        ? makeProviderFailure({
            class: "provider_error",
            message: cause.errorMessage,
            code: String(cause.code),
          })
        : undefined,
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

export const makeEmpryoAdapter = Effect.fn("makeEmpryoAdapter")(function* (
  options: EmpryoAdapterOptions,
) {
  return yield* makeAcpAdapter({
    instanceId: options.instanceId,
    flavor: makeEmpryoAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    environment: options.environment,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
  });
});

export type EmpryoAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeEmpryoAdapterDriver = (
  defaultModel: EmpryoAdapterOptions["defaultModel"],
): ProviderAdapterDriver<EmpryoSettings, EmpryoAdapterDriverEnv> => ({
  create: Effect.fn("EmpryoAdapterDriver.create")(
    function* (input: ProviderAdapterDriverCreateInput<EmpryoSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeEmpryoAdapter({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        defaultModel,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: EMPRYO_DRIVER_KIND,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: EMPRYO_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: "Failed to create the Empryo ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
