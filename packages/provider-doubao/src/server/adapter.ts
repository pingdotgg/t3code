import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import { type OrchestrationV2ProviderCapabilities, ProviderDriverKind } from "@t3tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";

import { DoubaoSettings } from "../settings.ts";
import {
  doubaoApprovalOptions,
  doubaoModeValue,
  doubaoPermissionDisposition,
  doubaoRuntimeModeForSessionMode,
  makeDoubaoAcpRuntime,
} from "./acpSupport.ts";

const DOUBAO_PROVIDER = ProviderDriverKind.make("doubao");
const DEFAULT_DOUBAO_SETTINGS = Schema.decodeSync(DoubaoSettings)({});
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

const DoubaoProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

/**
 * Doubao reports `-32000` with a user-facing message ("The model 'x' is not
 * available…"); surface it instead of the generic failure text.
 */
function doubaoPromptFailure(cause: unknown) {
  return makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause) ? { message: cause.errorMessage, code: String(cause.code) } : {}),
    class: "provider_error",
  });
}

export interface DoubaoAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: DoubaoSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  /** Replaces the `doubao` launch (replay tests). Doubao's session setup still applies. */
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
}

function makeDoubaoAcpAdapterFlavor(options: DoubaoAdapterV2Options): AcpAdapterV2Flavor {
  const makeRuntime =
    options.makeRuntime ??
    ((input: AcpAdapterV2RuntimeInput) => {
      const { runtimePolicy: _runtimePolicy, processEnvironment, ...runtimeInput } = input;
      return makeDoubaoAcpRuntime({
        ...runtimeInput,
        settings: options.settings,
        environment: { ...options.environment, ...processEnvironment },
      });
    });
  return {
    driver: DOUBAO_PROVIDER,
    runtimeHarness: "Doubao",
    capabilities: DoubaoProviderCapabilitiesV2,
    makeRuntime,
    promptFailure: doubaoPromptFailure,
    permissionDisposition: doubaoPermissionDisposition,
    approvalOptions: doubaoApprovalOptions,
    /**
     * Doubao exposes permission as an ACP session mode (`session/set_mode`), not a
     * config option, so T3's runtime mode is applied as the session's mode.
     */
    sessionModeForPolicy: (policy) => doubaoModeValue(policy),
    /**
     * Doubao's modes are permission levels, so a mode the user picked in the
     * composer must be placed within the thread's runtime mode before it applies.
     */
    runtimeModeForSessionMode: doubaoRuntimeModeForSessionMode,
    // Doubao 2.38.4 rejects both T3's stdio bridge and HTTP MCP; native tools still work.
    skipInjectedMcpServers: true,
    /** Doubao selects models through its `model` config option. */
    modelOptionArrivesLate: false,
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  };
}

const makeDoubaoAdapterV2 = Effect.fn("makeDoubaoAdapterV2")(function* (
  options: DoubaoAdapterV2Options,
) {
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeDoubaoAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type DoubaoAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const DoubaoAdapterV2Driver: ProviderAdapterDriver<
  DoubaoSettings,
  DoubaoAdapterV2DriverEnv
> = {
  driverKind: DOUBAO_PROVIDER,
  configSchema: DoubaoSettings,
  defaultConfig: (): DoubaoSettings => DEFAULT_DOUBAO_SETTINGS,
  create: Effect.fn("DoubaoAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<DoubaoSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeDoubaoAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: DOUBAO_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: DOUBAO_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create Doubao ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
};
