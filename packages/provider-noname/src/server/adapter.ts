import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  resolveSelfInvocation,
  type SelfInvocation,
  selfInvocationArgs,
} from "@t3tools/shared/nodeRuntime";
import { ProviderDriverKind, type OrchestrationV2ProviderCapabilities } from "@t3tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilities,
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
import { NONAME_URL_ENV } from "../bridge.ts";
import { type NoNameSettings, noNameServerUrl } from "../settings.ts";

const NONAME_PROVIDER = ProviderDriverKind.make("noname");

/** NoName keeps its own history, so T3 cannot roll a conversation back inside it. */
const NoNameProviderCapabilities = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
  },
  threads: {
    ...AcpProviderCapabilities.threads,
    canRollbackThread: false,
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface NoNameAdapterOptions {
  readonly instanceId: Parameters<typeof makeAcpAdapter>[0]["instanceId"];
  readonly settings: NoNameSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
}

function buildNoNameAcpSpawnInput(
  selfInvocation: SelfInvocation,
  settings: Pick<NoNameSettings, "serverUrl">,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: selfInvocation.command,
    args: [...selfInvocationArgs(selfInvocation, ["noname-acp"])],
    cwd,
    env: {
      ...environment,
      ELECTRON_RUN_AS_NODE: "1",
      [NONAME_URL_ENV]: noNameServerUrl(settings),
    },
  };
}

function makeNoNameAcpAdapterFlavor(options: NoNameAdapterOptions): AcpAdapterFlavor {
  return {
    driver: NONAME_PROVIDER,
    runtimeHarness: "NoName",
    capabilities: NoNameProviderCapabilities,
    makeRuntime: (input: AcpAdapterRuntimeInput) => {
      const { runtimePolicy: _runtimePolicy, processEnvironment, ...runtimeInput } = input;
      return Effect.gen(function* () {
        const context = yield* Layer.build(
          AcpSessionRuntime.layer({
            ...runtimeInput,
            // T3 has the thread's history; NoName's replay would repeat it.
            resumeMethod: "resume",
            // Stop ends only once NoName reports the turn over, so nothing keeps writing after.
            cancelBehavior: "wait-for-prompt",
            spawn: buildNoNameAcpSpawnInput(options.selfInvocation, options.settings, input.cwd, {
              ...options.environment,
              ...processEnvironment,
            }),
          }),
        );
        return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
          Effect.provide(context),
        );
      });
    },
  };
}

const makeNoNameAdapter = Effect.fn("makeNoNameAdapter")(function* (options: NoNameAdapterOptions) {
  return yield* makeAcpAdapter({
    instanceId: options.instanceId,
    flavor: makeNoNameAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
  });
});

export type NoNameAdapterDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const NoNameAdapterDriver: ProviderAdapterDriver<NoNameSettings, NoNameAdapterDriverEnv> = {
  create: Effect.fn("NoNameAdapterDriver.create")(
    function* (input: ProviderAdapterDriverCreateInput<NoNameSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeNoNameAdapter({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: NONAME_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: NONAME_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create NoName ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
};
