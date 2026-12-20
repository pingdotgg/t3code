import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as LayerMap from "effect/LayerMap";
import * as Environments from "./Environments.ts";
import * as SidebarApi from "./SidebarApi.ts";
import type { CoreServerState } from "../domain/settings/CoreSettingsDomain.ts";
import * as ThreadApiFixtures from "./ThreadApi.test-fixtures.ts";
import * as T3RpcFixtures from "./T3Rpc.test-fixtures.ts";
import * as ServerConfigFixtures from "./ServerConfig.test-fixtures.ts";
import * as LinkedThreadsApiFixtures from "./LinkedThreadsApi.test-fixtures.ts";
import * as DeviceApiFixtures from "./DeviceApi.test-fixtures.ts";
import * as PreviewApiFixtures from "./PreviewApi.test-fixtures.ts";
import * as SidebarApiFixtures from "./SidebarApi.test-fixtures.ts";
import * as FilesApiFixtures from "./FilesApi.test-fixtures.ts";
import * as SettingsDataApiFixtures from "./SettingsDataApi.test-fixtures.ts";
import * as SettingsAgentsApiFixtures from "./SettingsAgentsApi.test-fixtures.ts";
import * as SourceControlApiFixtures from "./SourceControlApi.test-fixtures.ts";
import * as WorkflowsApiFixtures from "./WorkflowsApi.test-fixtures.ts";
import * as ComposerApiFixtures from "./ComposerApi.test-fixtures.ts";
import * as SettingsCoreApiFixtures from "./SettingsCoreApi.test-fixtures.ts";
import * as T3ServerFixtures from "./T3Server.test-fixtures.ts";
import { EnvironmentServices } from "./EnvironmentServices.ts";

/** Tests: each environment gets its own memory T3Server, seeded by `shells`. */
export const makeMemory = (
  seeds: Readonly<Record<string, Parameters<typeof T3ServerFixtures.makeMemory>[0]>> = {},
  sidebarApi: Layer.Layer<SidebarApi.SidebarApi> = SidebarApiFixtures.layerMemory,
  /** Each environment's server settings, by environment id. */
  serverSeeds: Readonly<Record<string, Partial<CoreServerState>>> = {},
  /** Each environment's server config, by environment id; others never report one. */
  serverConfigs: Readonly<
    Record<string, Parameters<typeof ServerConfigFixtures.makeMemory>[0]>
  > = {},
) =>
  Layer.effect(
    EnvironmentServices,
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const map = yield* LayerMap.make((environmentId: EnvironmentId) =>
        Layer.mergeAll(
          T3ServerFixtures.makeMemory({ environmentId, ...seeds[environmentId] }),
          ThreadApiFixtures.layerMemory,
          ComposerApiFixtures.layerMemory,
          FilesApiFixtures.layerMemory,
          SourceControlApiFixtures.makeMemory(environmentId),
          sidebarApi,
          LinkedThreadsApiFixtures.layerMemory,
          WorkflowsApiFixtures.layerMemory,
          SettingsDataApiFixtures.layerMemory,
          SettingsAgentsApiFixtures.layerMemory,
          // Fresh: the root built this same layer for the primary's settings.
          Layer.fresh(
            SettingsCoreApiFixtures.layerServerSettingsFromMemory.pipe(
              Layer.provide(
                SettingsCoreApiFixtures.makeMemory({ server: serverSeeds[environmentId] ?? {} }),
              ),
            ),
          ),
          DeviceApiFixtures.layerMemory,
          PreviewApiFixtures.layerMemory,
          ServerConfigFixtures.makeMemory(serverConfigs[environmentId]),
          T3RpcFixtures.layerUnavailable,
        ),
      );
      return EnvironmentServices.of({
        primaryId: environments.primaryId,
        get: (environmentId) => map.get(environmentId),
      });
    }),
  );
