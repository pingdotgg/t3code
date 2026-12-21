import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AtomRegistry } from "effect/reactivity";
import { Router } from "effect/ui";
import { TestHtmlHost } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import { AppRoute } from "../routes.ts";
import * as FakeMicrophone from "../../testkit/FakeMicrophone.ts";
import { PageLocation } from "./connection/platform.ts";
import * as MediaReader from "./MediaReader.ts";
import * as T3ServerFixtures from "./T3Server.test-fixtures.ts";
import * as AttachmentUploadsFixtures from "./AttachmentUploads.test-fixtures.ts";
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
import * as LinkedThreadViews from "./LinkedThreadViews.ts";
import * as LinkedEnvironmentsFixtures from "./LinkedEnvironments.test-fixtures.ts";
import * as ReadAloudFixtures from "./ReadAloud.test-fixtures.ts";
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

const MEMORY_PAGE_ORIGIN = "http://memory.test";

/** The page's address, at `url` as the memory Router starts it. */
export const memoryPageLocation = (url: string) =>
  Layer.succeed(PageLocation, {
    origin: MEMORY_PAGE_ORIGIN,
    href: Effect.succeed(new URL(url, MEMORY_PAGE_ORIGIN).href),
  });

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
  connectionStates?: Parameters<typeof EnvironmentsFixtures.makeMemory>[1],
  serverConfigs: Parameters<typeof EnvironmentServicesFixtures.makeMemory>[3] = {},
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
    LinkedThreadViews.layer,
    LinkedEnvironmentsFixtures.layerMemory,
    ReadAloudFixtures.layerMemory,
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
    AttachmentUploadsFixtures.makeMemory(),
    FakeMicrophone.layer,
    MediaReader.layerBrowser,
  ).pipe(
    Layer.provideMerge(RelayClientInstall.layer),
    // The app's one registry: services and components share it.
    Layer.provideMerge(AtomRegistry.layer),
    Layer.provideMerge(
      EnvironmentServicesFixtures.makeMemory(seeds, sidebarApi, {}, serverConfigs).pipe(
        Layer.provideMerge(EnvironmentsFixtures.makeMemory(environments, connectionStates)),
      ),
    ),
  );

export const layerMemory = makeMemory();

export interface AppTestOptions {
  /** The primary environment's memory server. */
  readonly server?: Parameters<typeof T3ServerFixtures.makeMemory>[0];
  readonly environments?: Parameters<typeof makeMemory>[0];
  readonly seeds?: Parameters<typeof makeMemory>[1];
  readonly sidebarApi?: Parameters<typeof makeMemory>[2];
  /** Supervisor states for environments that are not connected. */
  readonly connectionStates?: Parameters<typeof makeMemory>[3];
  /** Each non-primary environment's server config, by environment id. */
  readonly serverConfigs?: Parameters<typeof makeMemory>[4];
  /** Where `Router.memory` starts; `/` when omitted. */
  readonly url?: string;
  /** The memory Router's history, for a Play that checks its entries. */
  readonly history?: ReturnType<typeof Router.memoryHistory>;
}

// `TestHtmlHost` follows focus, so a Play can read what `HtmlCommand.focus` focused.
const testHost = Layer.merge(TestHost.layer(), TestHtmlHost.layer());

const appServices = (options: AppTestOptions) =>
  makeMemory(
    options.environments,
    options.seeds,
    options.sidebarApi,
    options.connectionStates,
    options.serverConfigs,
  ).pipe(
    Layer.provideMerge(T3ServerFixtures.makeMemory(options.server)),
    Layer.merge(
      Router.memory({
        routes: AppRoute,
        url: options.url ?? "/",
        ...(options.history === undefined ? {} : { history: options.history }),
      }),
    ),
    Layer.merge(memoryPageLocation(options.url ?? "/")),
  );

/**
 * The one test composition for Plays: every memory service over the memory server and a
 * memory Router, with `TestHost` and `TestHtmlHost` beneath.
 */
export const makeTest = (options: AppTestOptions = {}) =>
  appServices(options).pipe(Layer.provideMerge(testHost));

/**
 * `makeTest`'s services and memory Router without a test host, for browser tests that mount
 * the app with `BrowserHost` into a real page.
 */
export const makeBrowser = (options: AppTestOptions = {}) => appServices(options);

/** `makeTest`, with `overrides` replacing any of its services; they may read the others. */
export const makeTestWith = <A, E, R>(options: AppTestOptions, overrides: Layer.Layer<A, E, R>) =>
  overrides.pipe(Layer.provideMerge(appServices(options)), Layer.provideMerge(testHost));
