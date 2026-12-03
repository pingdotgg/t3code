import * as Layer from "effect/Layer";
import { AtomRegistry } from "effect/reactivity";
import * as SettingsDataAcrossEnvironments from "./SettingsDataAcrossEnvironments.ts";
import * as SourceControlAcrossEnvironments from "./SourceControlAcrossEnvironments.ts";
import * as RelayClientInstall from "./RelayClientInstall.ts";
import * as T3Connect from "./T3Connect.ts";
import * as CloudAuth from "./CloudAuth.ts";
import * as Environments from "./Environments.ts";
import * as DesktopHost from "./DesktopHost.ts";
import { AccountPageRoots } from "../components/clerk/accountPages.ts";
import * as DesktopShell from "./desktop/DesktopShell.ts";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";
import * as DesktopPreviewHost from "./desktop/DesktopPreviewHost.ts";
import * as PortForwards from "./desktop/PortForwards.ts";
import * as SnapShots from "./desktop/SnapShots.ts";
import * as UpdateEverything from "./desktop/UpdateEverything.ts";
import * as UpdateFleet from "./desktop/UpdateFleet.ts";
import * as UpdateTracks from "./desktop/UpdateTracks.ts";
import * as ThreadApiFixtures from "./ThreadApi.test-fixtures.ts";
import * as ProjectFaviconsFixtures from "./ProjectFavicons.test-fixtures.ts";
import * as T3RpcFixtures from "./T3Rpc.test-fixtures.ts";
import * as ServerConfigFixtures from "./ServerConfig.test-fixtures.ts";
import * as LinkedThreadsApiFixtures from "./LinkedThreadsApi.test-fixtures.ts";
import * as DeviceApiFixtures from "./DeviceApi.test-fixtures.ts";
import * as PreviewApiFixtures from "./PreviewApi.test-fixtures.ts";
import * as SidebarApiFixtures from "./SidebarApi.test-fixtures.ts";
import * as FilesApiFixtures from "./FilesApi.test-fixtures.ts";
import * as OnboardingApiFixtures from "./OnboardingApi.test-fixtures.ts";
import * as SettingsDataApiFixtures from "./SettingsDataApi.test-fixtures.ts";
import * as SettingsAgentsApiFixtures from "./SettingsAgentsApi.test-fixtures.ts";
import * as SourceControlApiFixtures from "./SourceControlApi.test-fixtures.ts";
import * as WorkflowsApiFixtures from "./WorkflowsApi.test-fixtures.ts";
import * as ComposerApiFixtures from "./ComposerApi.test-fixtures.ts";
import * as SettingsCoreApiFixtures from "./SettingsCoreApi.test-fixtures.ts";
import * as EnvironmentsFixtures from "./Environments.test-fixtures.ts";
import * as EnvironmentServicesFixtures from "./EnvironmentServices.test-fixtures.ts";

export const PRIMARY_MEMORY_ENVIRONMENT = {
  environmentId: memoryEnvironmentId,
  label: "Local",
  primary: true,
  phase: "connected",
  error: null,
  address: null,
} satisfies Environments.EnvironmentEntry;

/**
 * Area memory services for play tests; pair with makeT3ServerMemoryLayer for the primary.
 * `environments` lists every environment; `seeds` gives each non-primary one its shell.
 */
export const makeMemory = (
  environments: ReadonlyArray<Environments.EnvironmentEntry> = [PRIMARY_MEMORY_ENVIRONMENT],
  seeds: Parameters<typeof EnvironmentServicesFixtures.makeMemory>[0] = {},
  /** Every environment's SidebarApi, so a test can watch what each one is asked. */
  sidebarApi: Parameters<
    typeof EnvironmentServicesFixtures.makeMemory
  >[1] = SidebarApiFixtures.layerMemory,
) =>
  Layer.mergeAll(
    ThreadApiFixtures.layerMemory,
    ComposerApiFixtures.layerMemory,
    sidebarApi,
    SettingsCoreApiFixtures.layerServerSettingsFromMemory.pipe(
      Layer.provideMerge(SettingsCoreApiFixtures.layerMemory),
    ),
    SettingsAgentsApiFixtures.layerMemory,
    SettingsDataAcrossEnvironments.layer.pipe(Layer.provide(SettingsDataApiFixtures.layerMemory)),
    FilesApiFixtures.layerMemory,
    PreviewApiFixtures.layerMemory,
    SourceControlAcrossEnvironments.layer.pipe(Layer.provide(SourceControlApiFixtures.layerMemory)),
    WorkflowsApiFixtures.layerMemory,
    OnboardingApiFixtures.layerMemory,
    DeviceApiFixtures.layerMemory,
    LinkedThreadsApiFixtures.layerMemory,
    ProjectFaviconsFixtures.layerMemory,
    ServerConfigFixtures.layerMemory,
    CloudAuth.layerDisabled,
    T3Connect.layerUnavailable,
    DesktopHost.layerUnavailable,
    AccountPageRoots.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          CloudAuth.layerDisabled,
          T3Connect.layerUnavailable,
          DesktopHost.layerUnavailable,
        ),
      ),
    ),
    DesktopShell.layerFor(undefined),
    DesktopPreviewHost.layerDisabled,
    PortForwards.layerUnavailable,
    SnapShots.layerUnavailable,
    UpdateTracks.layerUnavailable,
    UpdateEverything.layerFor(UpdateFleet.layerEmpty, DesktopHost.layerUnavailable),
    T3RpcFixtures.layerUnavailable,
  ).pipe(
    Layer.provideMerge(RelayClientInstall.layer),
    // The app's one registry: services and components share it.
    Layer.provideMerge(AtomRegistry.layer),
    Layer.provideMerge(
      EnvironmentServicesFixtures.makeMemory(seeds, sidebarApi).pipe(
        Layer.provideMerge(EnvironmentsFixtures.makeMemory(environments)),
      ),
    ),
  );

export const layerMemory = makeMemory();
