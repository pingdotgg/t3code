import type { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as LayerMap from "effect/LayerMap";
import * as Stream from "effect/Stream";

import * as ComposerApi from "./ComposerApi.ts";
import * as Environments from "./Environments.ts";
import * as FilesApi from "./FilesApi.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as SourceControlApi from "./SourceControlApi.ts";
import * as T3Rpc from "./T3Rpc.ts";
import * as T3Server from "./T3Server.ts";
import * as ThreadApi from "./ThreadApi.ts";
import * as SidebarApi from "./SidebarApi.ts";
import * as WorkflowsApi from "./WorkflowsApi.ts";
import * as DeviceApi from "./DeviceApi.ts";
import * as PreviewApi from "./PreviewApi.ts";
import * as SettingsDataApi from "./SettingsDataApi.ts";
import * as SettingsAgentsApi from "./SettingsAgentsApi.ts";
import * as ServerSettingsApi from "./ServerSettingsApi.ts";
import * as SettingsCoreApi from "./SettingsCoreApi.ts";
import type { CoreServerState } from "../components/settings/CoreSettingsDomain.ts";
import * as LinkedThreadsApi from "./LinkedThreadsApi.ts";

/**
 * The server-bound services a view of one environment uses (a thread, workflows, usage, the
 * server's settings pages), bound to that environment. Client settings and preferences
 * (SettingsCoreApi) stay app-wide; its server half is ServerSettingsApi, which is per environment.
 */
export type EnvironmentServiceSet =
  | T3Rpc.T3Rpc
  | ServerConfig.ServerConfig
  | T3Server.T3Server
  | ThreadApi.ThreadApi
  | ComposerApi.ComposerApi
  | FilesApi.FilesApi
  | SourceControlApi.SourceControlApi
  | SidebarApi.SidebarApi
  | LinkedThreadsApi.LinkedThreadsApi
  | WorkflowsApi.WorkflowsApi
  | SettingsDataApi.SettingsDataApi
  | SettingsAgentsApi.SettingsAgentsApi
  | ServerSettingsApi.ServerSettingsApi
  | DeviceApi.DeviceApi
  | PreviewApi.PreviewApi;

/**
 * Per-environment copies of those services for every environment but the primary, which the
 * app root provides. Built on first use and shared, so each environment keeps one config and
 * one shell subscription however many views read it.
 */
export class EnvironmentServices extends Context.Service<
  EnvironmentServices,
  {
    /** The primary environment, whose services are the app root's own. */
    readonly primaryId: Effect.Effect<EnvironmentId>;
    /** Another environment's services; the primary's go through `environmentLayer`. */
    readonly get: (environmentId: EnvironmentId) => Layer.Layer<EnvironmentServiceSet>;
  }
>()("@t3tools/web-effect/services/EnvironmentServices") {}

/** The parent's services as they are, such as the app root's across every environment. */
export const parentLayer: Layer.Layer<EnvironmentServiceSet, never, EnvironmentServiceSet> =
  Layer.effectContext(Effect.context<EnvironmentServiceSet>());

/** The services of `environmentId`; the primary's are the parent's, passed through. */
export const environmentLayer = (
  environmentId: EnvironmentId,
): Layer.Layer<EnvironmentServiceSet, never, EnvironmentServiceSet | EnvironmentServices> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const services = yield* EnvironmentServices;
      return environmentId === (yield* services.primaryId)
        ? parentLayer
        : services.get(environmentId);
    }),
  );

/** Runs `stream` against `environmentId`'s services, held while it runs. */
export const streamInEnvironment =
  (environmentId: EnvironmentId) =>
  <A, E, R>(stream: Stream.Stream<A, E, R>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const services = yield* EnvironmentServices;
        return environmentId === (yield* services.primaryId)
          ? stream
          : stream.pipe(Stream.provide(services.get(environmentId)));
      }),
    );

const areaLayers = Layer.mergeAll(
  T3Server.layer,
  ThreadApi.layer,
  ComposerApi.layer,
  FilesApi.layer,
  SourceControlApi.layer,
  SidebarApi.layer,
  LinkedThreadsApi.layer,
  WorkflowsApi.layer,
  SettingsDataApi.layer,
  SettingsAgentsApi.layer,
  ServerSettingsApi.layer,
  DeviceApi.layer,
  PreviewApi.layer,
);

/**
 * One environment's services; the environment registry and atoms come from the app root.
 * Fresh, because the root built these same layers for the primary, and a LayerMap's memo map
 * falls back to the root's: unfreshened, every environment would get the primary's instances.
 */
const servicesFor = (environmentId: EnvironmentId) =>
  Layer.fresh(
    areaLayers.pipe(
      Layer.provideMerge(ServerConfig.layer),
      Layer.provideMerge(T3Rpc.layerForEnvironment(environmentId)),
    ),
  );

const make = Effect.gen(function* () {
  const environments = yield* Environments.Environments;
  const map = yield* LayerMap.make(servicesFor, { idleTimeToLive: "30 seconds" });
  return EnvironmentServices.of({
    primaryId: environments.primaryId,
    get: (environmentId) => map.get(environmentId),
  });
});

export const layer = Layer.effect(EnvironmentServices, make);

/** Tests: each environment gets its own memory T3Server, seeded by `shells`. */
export const makeMemory = (
  seeds: Readonly<Record<string, Parameters<typeof T3Server.makeMemory>[0]>> = {},
  sidebarApi: Layer.Layer<SidebarApi.SidebarApi> = SidebarApi.layerMemory,
  /** Each environment's server settings, by environment id. */
  serverSeeds: Readonly<Record<string, Partial<CoreServerState>>> = {},
) =>
  Layer.effect(
    EnvironmentServices,
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const map = yield* LayerMap.make((environmentId: EnvironmentId) =>
        Layer.mergeAll(
          T3Server.makeMemory({ environmentId, ...seeds[environmentId] }),
          ThreadApi.layerMemory,
          ComposerApi.layerMemory,
          FilesApi.layerMemory,
          SourceControlApi.makeMemory(environmentId),
          sidebarApi,
          LinkedThreadsApi.layerMemory,
          WorkflowsApi.layerMemory,
          SettingsDataApi.layerMemory,
          SettingsAgentsApi.layerMemory,
          // Fresh: the root built this same layer for the primary's settings.
          Layer.fresh(
            SettingsCoreApi.layerServerSettingsFromMemory.pipe(
              Layer.provide(
                SettingsCoreApi.makeMemory({ server: serverSeeds[environmentId] ?? {} }),
              ),
            ),
          ),
          DeviceApi.layerMemory,
          PreviewApi.layerMemory,
          ServerConfig.layerMemory,
          T3Rpc.layerUnavailable,
        ),
      );
      return EnvironmentServices.of({
        primaryId: environments.primaryId,
        get: (environmentId) => map.get(environmentId),
      });
    }),
  );

/**
 * Hands `run` the T3Server of `environmentId` (the app root's for the primary), holding that
 * environment's services for as long as `run` runs.
 */
export const makeWithServer = Effect.gen(function* () {
  const root = yield* T3Server.T3Server;
  const services = yield* EnvironmentServices;
  return <A, E>(
    environmentId: EnvironmentId,
    run: (server: T3Server.T3Server["Service"]) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E> =>
    Effect.flatMap(services.primaryId, (primaryId) =>
      environmentId === primaryId
        ? run(root)
        : Effect.provide(
            Effect.flatMap(Effect.service(T3Server.T3Server), run),
            services.get(environmentId),
          ),
    );
});
