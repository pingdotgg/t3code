import {
  type CodexSettings,
  type OrchestrationV2ProviderSession,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";
import type * as CodexClient from "effect-codex-app-server/client";

import * as PortScanner from "../preview/PortScanner.ts";

const CODEX_PROVIDER = ProviderDriverKind.make("codex");

export interface CodexAppServerClientFactoryShape {
  readonly open: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
    readonly providerSessionId: OrchestrationV2ProviderSession["id"];
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
    readonly settings: CodexSettings;
    readonly environment: NodeJS.ProcessEnv;
  }) => Effect.Effect<
    CodexClient.CodexAppServerClient["Service"],
    ProviderAdapter.ProviderAdapterOpenSessionError,
    Scope.Scope
  >;
}

export class CodexAppServerClientFactory extends Context.Service<
  CodexAppServerClientFactory,
  CodexAppServerClientFactoryShape
>()("t3/provider/CodexAppServerClientFactory") {}

let codexAdapterModulePromise:
  | Promise<typeof import("../orchestration-v2/Adapters/CodexAdapterV2.ts")>
  | undefined;

export function loadCodexAdapterModule() {
  if (codexAdapterModulePromise === undefined) {
    codexAdapterModulePromise = import("../orchestration-v2/Adapters/CodexAdapterV2.ts").catch(
      (error) => {
        codexAdapterModulePromise = undefined;
        throw error;
      },
    );
  }
  return codexAdapterModulePromise;
}

export const layerAppServerClientFactory: Layer.Layer<
  CodexAppServerClientFactory,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | PortScanner.PortDiscovery
  | ProviderEventLoggers.ProviderEventLoggers
> = Layer.effect(
  CodexAppServerClientFactory,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
    const agentScope = yield* AgentScope;
    const portDiscovery = yield* PortScanner.PortDiscovery;

    return CodexAppServerClientFactory.of({
      open: Effect.fn("CodexAdapterV2.open")(function* (input) {
        const mod = yield* Effect.tryPromise({
          try: loadCodexAdapterModule,
          catch: (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: CODEX_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        });
        return yield* mod.openCodexAppServerClient(input, {
          spawner,
          nativeEventLogger,
          agentScope,
          portDiscovery,
        });
      }),
    });
  }),
);
