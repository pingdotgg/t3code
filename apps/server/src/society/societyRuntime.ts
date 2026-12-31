import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { createSocietyEngine } from "@t3tools/society/core";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpServer from "effect/http/HttpServer";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { SocietyRuntime, type SocietyRuntimeShape } from "./societyService.ts";
import { createT3Bridge } from "./t3Bridge.ts";

export { SocietyRuntime, type SocietyRuntimeShape };

export const layer = Layer.effect(
  SocietyRuntime,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const managedProjectFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const projectService = yield* ProjectService.ProjectService;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const threadLaunch = yield* ThreadLaunch.ThreadLaunchService;
    const threadManagement = yield* ThreadManagement.ThreadManagementService;
    const eventSink = yield* EventSink.EventSinkV2;
    const eventStore = yield* OrchestrationEventStore.OrchestrationEventStore;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const terminalManager = yield* TerminalManager.TerminalManager;
    const textGeneration = yield* TextGeneration.TextGeneration;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const fileSystem = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
    const context = yield* Effect.context<never>();

    const port = { current: config.port };
    const httpServer = yield* Effect.serviceOption(HttpServer.HttpServer);
    if (Option.isSome(httpServer)) {
      const address = httpServer.value.address;
      if (
        (address._tag === "InetAddressV4" || address._tag === "InetAddressV6") &&
        address.port > 0
      ) {
        port.current = address.port;
      }
    }

    const runtime = createT3Bridge({
      context,
      config,
      managedProjectFolders,
      projectService,
      projectionStore,
      threadLaunch,
      threadManagement,
      eventSink,
      eventStore,
      serverSettings,
      providerRegistry,
      terminalManager,
      textGeneration,
      idAllocator,
      fileSystem,
      port,
    });
    // The bridge's event streams run for the life of the layer.
    yield* runtime.start.pipe(Effect.forkScoped, Effect.asVoid);

    const engine = createSocietyEngine({
      bridge: runtime.bridge,
      enableDetachedDiscovery: true,
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => engine.stop()).pipe(Effect.ignoreCause));

    // A fresh home has no project or provider yet: attach event listeners without creating a
    // synthetic project/master thread, so first-run onboarding (/welcome) still runs cleanly.
    // Full bootstrap runs once a project exists or when Master / a thread injection is requested.
    const runWithContext = Effect.runPromiseWith(context);
    let bootstrapped = false;
    let bootstrapPromise: Promise<void> | null = null;
    const bootstrap = (options?: { readonly allowFresh?: boolean | undefined }): Promise<void> => {
      if (bootstrapped) return Promise.resolve();
      if (bootstrapPromise !== null) return bootstrapPromise;
      const pending = (async () => {
        try {
          if (options?.allowFresh !== true && engine.registry.findMaster() === null) {
            const projects = await runtime.bridge.listProjects();
            if (projects.length === 0) {
              await engine.start({ bootstrapMaster: false });
              return;
            }
          }
          await engine.start();
          bootstrapped = true;
        } catch (error) {
          await runWithContext(
            Effect.logWarning("Society startup is deferred until a project and model exist", {
              cause: error,
            }),
          );
        } finally {
          bootstrapPromise = null;
        }
      })();
      bootstrapPromise = pending;
      return pending;
    };

    yield* Effect.forkScoped(Effect.promise(() => bootstrap()));

    const getThreadInjection = Effect.fn("SocietyRuntime.getThreadInjection")(function* (
      threadId: ThreadId,
    ) {
      if (!bootstrapped) {
        yield* Effect.promise(() => bootstrap({ allowFresh: true })).pipe(Effect.ignore);
      }
      return yield* Effect.promise(() => engine.getThreadInjection(threadId)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to build society instructions for a thread", { cause }).pipe(
            Effect.as(null),
          ),
        ),
      );
    });

    return SocietyRuntime.of({
      engine,
      getThreadInjection,
      setBoundPort: (nextPort: number) => {
        runtime.setBoundPort(nextPort);
      },
    });
  }),
);
