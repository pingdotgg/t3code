import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";

import type { BobSettings } from "../settings.ts";
import {
  bobApprovalOptions,
  bobAutoApproves,
  bobPermissionDisposition,
  makeBobAcpRuntime,
} from "./acpSupport.ts";
import {
  BOB_DRIVER_KIND,
  BOB_TEAM_CONFIG_ID,
  BobProviderCapabilities,
  type BobMode,
} from "./constants.ts";
import { makeBobCommandOutputAccumulator } from "./commandOutput.ts";
import { bobElicitationForm } from "./elicitation.ts";
import { bobPromptFailure, bobRequiresSignIn } from "./errors.ts";
import { extractBobSubagentUpdate } from "./subagents.ts";

export { BOB_DRIVER_KIND } from "./constants.ts";

export interface BobAdapterOptions {
  readonly instanceId: Parameters<typeof makeAcpAdapter>[0]["instanceId"];
  readonly settings: BobSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
  /** Receives the modes a session advertises, custom modes included. */
  readonly onModes?: (modes: ReadonlyArray<BobMode>) => Effect.Effect<void>;
  /** Replaces the `bob acp` launch (replay tests). Bob's session setup still applies. */
  readonly makeRuntime?: (
    input: AcpAdapterRuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly testHooks?: Parameters<typeof makeAcpAdapter>[0]["testHooks"];
}

function makeBobAcpAdapterFlavor(options: BobAdapterOptions): AcpAdapterFlavor {
  const makeRuntime =
    options.makeRuntime ??
    ((input: AcpAdapterRuntimeInput) => {
      const { runtimePolicy, processEnvironment, ...runtimeInput } = input;
      return makeBobAcpRuntime({
        ...runtimeInput,
        settings: options.settings,
        environment: { ...options.environment, ...processEnvironment },
        // A launch flag, so a runtime-mode change opens a new session to apply it.
        autoApprove: bobAutoApproves(runtimePolicy),
      });
    });
  const onModes = options.onModes;
  return {
    driver: BOB_DRIVER_KIND,
    runtimeHarness: "IBM Bob",
    capabilities: BobProviderCapabilities,
    deferMcpTools: "proxy",
    makeRuntime,
    promptFailure: bobPromptFailure,
    requiresSignIn: bobRequiresSignIn,
    // `session/load` replays the whole task after its result with no end marker.
    preferResumeSession: true,
    ownedModelOptionIds: [BOB_TEAM_CONFIG_ID],
    // Bob's modes choose a persona and its tools; approvals apply in every one of them.
    runtimeModeForSessionMode: () => "approval-required",
    permissionDisposition: bobPermissionDisposition,
    approvalOptions: bobApprovalOptions,
    extractElicitationForm: bobElicitationForm,
    normalizeSessionUpdate: makeBobCommandOutputAccumulator(),
    extractSubagentUpdate: extractBobSubagentUpdate,
    ...(onModes === undefined
      ? {}
      : {
          onSessionConfigurationUpdate: (_configOptions, modeState) =>
            onModes(modeState?.availableModes ?? []),
        }),
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

export const makeBobAdapter = Effect.fn("makeBobAdapter")(function* (options: BobAdapterOptions) {
  return yield* makeAcpAdapter({
    instanceId: options.instanceId,
    flavor: makeBobAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type BobAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

/** `onModes` hands the modes a live session advertises to the provider snapshot. */
export const makeBobAdapterDriver = (
  onModes: (modes: ReadonlyArray<BobMode>) => Effect.Effect<void>,
): ProviderAdapterDriver<BobSettings, BobAdapterDriverEnv> => ({
  create: Effect.fn("BobAdapterDriver.create")(
    function* (input: ProviderAdapterDriverCreateInput<BobSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeBobAdapter({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        onModes,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: BOB_DRIVER_KIND,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: BOB_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: "Failed to create the IBM Bob ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
