import * as Option from "effect/Option";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import type { FxSettings } from "../settings.ts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  applyFxEffortDefault,
  applyFxModelSelection,
  FX_DRIVER_KIND,
  FX_SESSION_META,
  fxPermissionDisposition,
  type FxModelChoice,
  FX_MODE_CONFIG_ID,
  fxToolCallWasCancelled,
  fxSessionModeForPolicy,
  makeFxAcpRuntime,
  withFxSessionMode,
} from "./acpSupport.ts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { extractFxSubagentUpdate, withFxSubagentHooks } from "./subagents.ts";

import { FxProviderCapabilities } from "./constants.ts";
export { FX_DRIVER_KIND } from "./constants.ts";

const decodeFxSteeringCapability = Schema.decodeUnknownOption(
  Schema.Struct({ fx: Schema.Struct({ steering: Schema.Literal(true) }) }),
);
/** fx 0.0.18+ advertises steering; a `session/prompt` marked `fx.steer` then joins the running turn. */
const fxSteersWithPrompt = (initializeResult: EffectAcpSchema.InitializeResponse) =>
  Option.isSome(decodeFxSteeringCapability(initializeResult.agentCapabilities?._meta));

export { fxSubagentOutcome } from "./subagents.ts";

export interface FxAdapterOptions {
  readonly instanceId: Parameters<typeof makeAcpAdapter>[0]["instanceId"];
  readonly settings: FxSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  /** The backend and model "Default" runs in a folder, which `fx status` reports there. */
  readonly defaultChoice?: (cwd: string) => Effect.Effect<FxModelChoice | undefined>;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
  readonly testHooks?: Parameters<typeof makeAcpAdapter>[0]["testHooks"];
  /** Replaces the `fx acp` launch (replay tests). fx's session setup still applies. */
  readonly makeRuntime?: (
    input: AcpAdapterRuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
}

function makeFxAcpAdapterFlavor(options: FxAdapterOptions): AcpAdapterFlavor {
  const makeRuntime =
    options.makeRuntime ??
    (({ runtimePolicy: _runtimePolicy, processEnvironment, ...input }: AcpAdapterRuntimeInput) =>
      makeFxAcpRuntime({
        ...input,
        fxSettings: options.settings,
        environment: { ...options.environment, ...processEnvironment },
      }));
  // A runtime serves one folder; "Default" resolves there.
  const runtimeCwds = new WeakMap<AcpSessionRuntime.AcpSessionRuntime["Service"], string>();
  return {
    driver: FX_DRIVER_KIND,
    runtimeHarness: "fx",
    capabilities: FxProviderCapabilities,
    deferMcpTools: "proxy",
    makeRuntime: (input) =>
      makeRuntime({ ...input, sessionMeta: () => FX_SESSION_META }).pipe(
        Effect.map((runtime) => withFxSubagentHooks(withFxSessionMode(runtime))),
        Effect.tap((runtime) => Effect.sync(() => runtimeCwds.set(runtime, input.cwd))),
      ),
    applyModelSelection: ({ runtime, modelSelection }) => {
      const cwd = runtimeCwds.get(runtime);
      return applyFxModelSelection(
        runtime,
        modelSelection,
        cwd === undefined ? undefined : options.defaultChoice?.(cwd),
      ).pipe(Effect.tap(() => applyFxEffortDefault(runtime, modelSelection)));
    },
    ownedModelOptionIds: [FX_MODE_CONFIG_ID],
    lockSessionModeToPolicy: true,
    sessionModeForPolicy: fxSessionModeForPolicy,
    permissionDisposition: fxPermissionDisposition,
    extractSubagentUpdate: extractFxSubagentUpdate,
    // fx ends a prompt only once its subagents are quiet, so a child still shown running then
    // sends no report, e.g. under a `never` rule the clipped answer cut off.
    subagentsIdleOnTurnCompletion: true,
    // fx's cancel only stops waiting for subagent reports; close stops their work.
    closeSessionOnStop: true,
    isCancelledToolCall: fxToolCallWasCancelled,
    steersWithPrompt: fxSteersWithPrompt,
    steerPromptMeta: { fx: { steer: true } },
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

export const makeFxAdapter = Effect.fn("makeFxAdapter")(function* (options: FxAdapterOptions) {
  return yield* makeAcpAdapter({
    instanceId: options.instanceId,
    flavor: makeFxAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type FxAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeFxAdapterDriver = (
  defaultChoice: (cwd: string) => Effect.Effect<FxModelChoice | undefined>,
): ProviderAdapterDriver<FxSettings, FxAdapterDriverEnv> => ({
  create: Effect.fn("FxAdapterDriver.create")(
    function* (input: ProviderAdapterDriverCreateInput<FxSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeFxAdapter({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        defaultChoice,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: FX_DRIVER_KIND,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: FX_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: "Failed to create the fx ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
