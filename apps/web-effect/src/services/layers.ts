import * as Layer from "effect/Layer";
import { AtomRegistry } from "effect/reactivity";

import * as ThreadApi from "./ThreadApi.ts";
import * as ComposerApi from "./ComposerApi.ts";
import * as SidebarApi from "./SidebarApi.ts";
import * as ServerSettingsApi from "./ServerSettingsApi.ts";
import * as SettingsCoreApi from "./SettingsCoreApi.ts";
import * as SettingsAgentsApi from "./SettingsAgentsApi.ts";
import * as SettingsDataApi from "./SettingsDataApi.ts";
import * as SettingsDataAcrossEnvironments from "./SettingsDataAcrossEnvironments.ts";
import * as FilesApi from "./FilesApi.ts";
import * as PreviewApi from "./PreviewApi.ts";
import * as ProjectFavicons from "./ProjectFavicons.ts";
import * as SourceControlApi from "./SourceControlApi.ts";
import * as SourceControlAcrossEnvironments from "./SourceControlAcrossEnvironments.ts";
import * as WorkflowsApi from "./WorkflowsApi.ts";
import * as OnboardingApi from "./OnboardingApi.ts";
import * as DeviceApi from "./DeviceApi.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as LinkedThreadsApi from "./LinkedThreadsApi.ts";
import * as T3Rpc from "./T3Rpc.ts";
import * as RelayClientInstall from "./RelayClientInstall.ts";
import * as T3Connect from "./T3Connect.ts";
import * as T3Server from "./T3Server.ts";
import * as CloudAuth from "./CloudAuth.ts";
import * as Environments from "./Environments.ts";
import * as EnvironmentServices from "./EnvironmentServices.ts";
import * as DesktopHost from "./DesktopHost.ts";
import * as DesktopShell from "./desktop/DesktopShell.ts";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";
import * as DesktopPreviewHost from "../components/desktop/preview/DesktopPreviewHost.ts";
import * as PortForwards from "../components/desktop/preview/PortForwards.ts";
import * as SnapShots from "../components/desktop/snapshot/SnapShots.ts";
import * as UpdateEverything from "../components/desktop/updates/UpdateEverything.ts";
import * as UpdateFleet from "../components/desktop/updates/UpdateFleet.ts";
import * as UpdateTracks from "../components/desktop/updates/UpdateTracks.ts";

/**
 * Every live service. The app-wide ones talk to the primary environment, the page's own
 * server; `EnvironmentServices` builds the thread services for any other environment.
 */
export const layer = Layer.mergeAll(
  T3Server.layer,
  ThreadApi.layer,
  ComposerApi.layer,
  SidebarApi.layer,
  SettingsCoreApi.layer.pipe(Layer.provideMerge(ServerSettingsApi.layer)),
  SettingsAgentsApi.layer,
  SettingsDataAcrossEnvironments.layer.pipe(Layer.provide(SettingsDataApi.layer)),
  FilesApi.layer,
  PreviewApi.layer,
  SourceControlAcrossEnvironments.layer.pipe(Layer.provide(SourceControlApi.layer)),
  WorkflowsApi.layer,
  OnboardingApi.layer,
  DeviceApi.layer,
  LinkedThreadsApi.layer,
  ProjectFavicons.layer,
  T3Connect.layer,
  DesktopHost.layer,
  DesktopShell.layer,
  DesktopPreviewHost.layer.pipe(Layer.provide(PreviewApi.layer)),
  PortForwards.layer,
  SnapShots.layer,
  UpdateTracks.layer,
  UpdateEverything.layer.pipe(
    Layer.provideMerge(UpdateFleet.layer),
    Layer.provide(DesktopHost.layer),
  ),
).pipe(
  Layer.provideMerge(ServerConfig.layer),
  Layer.provideMerge(T3Rpc.layerForEnvironment(null)),
  Layer.provideMerge(EnvironmentServices.layer),
  Layer.provideMerge(Environments.layer),
  Layer.provideMerge(CloudAuth.layer),
);

export const PRIMARY_MEMORY_ENVIRONMENT = {
  environmentId: memoryEnvironmentId,
  // oxlint-disable-next-line t3code/no-untranslated-copy -- play-test environment fixture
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
  seeds: Parameters<typeof EnvironmentServices.makeMemory>[0] = {},
  /** Every environment's SidebarApi, so a test can watch what each one is asked. */
  sidebarApi: Parameters<typeof EnvironmentServices.makeMemory>[1] = SidebarApi.layerMemory,
) =>
  Layer.mergeAll(
    ThreadApi.layerMemory,
    ComposerApi.layerMemory,
    sidebarApi,
    SettingsCoreApi.layerServerSettingsFromMemory.pipe(
      Layer.provideMerge(SettingsCoreApi.layerMemory),
    ),
    SettingsAgentsApi.layerMemory,
    SettingsDataAcrossEnvironments.layer.pipe(Layer.provide(SettingsDataApi.layerMemory)),
    FilesApi.layerMemory,
    PreviewApi.layerMemory,
    SourceControlAcrossEnvironments.layer.pipe(Layer.provide(SourceControlApi.layerMemory)),
    WorkflowsApi.layerMemory,
    OnboardingApi.layerMemory,
    DeviceApi.layerMemory,
    LinkedThreadsApi.layerMemory,
    ProjectFavicons.layerMemory,
    ServerConfig.layerMemory,
    CloudAuth.layerDisabled,
    T3Connect.layerUnavailable,
    DesktopHost.layerUnavailable,
    DesktopShell.layerFor(undefined),
    DesktopPreviewHost.layerDisabled,
    PortForwards.layerUnavailable,
    SnapShots.layerUnavailable,
    UpdateTracks.layerUnavailable,
    UpdateEverything.layerFor(UpdateFleet.layerEmpty, DesktopHost.layerUnavailable),
    RelayClientInstall.layer,
    T3Rpc.layerUnavailable,
    // App provides its own; tests that mount a part of it get one here.
    AtomRegistry.layer,
  ).pipe(
    Layer.provideMerge(
      EnvironmentServices.makeMemory(seeds, sidebarApi).pipe(
        Layer.provideMerge(Environments.makeMemory(environments)),
      ),
    ),
  );

export const layerMemory = makeMemory();
