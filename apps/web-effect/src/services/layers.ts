import * as Layer from "effect/Layer";

import * as AppClock from "../lib/appClock.ts";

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
import * as LinkedThreadViews from "./LinkedThreadViews.ts";
import * as LinkedEnvironments from "./LinkedEnvironments.ts";
import * as ReadAloud from "./ReadAloud.ts";
import * as T3Rpc from "./T3Rpc.ts";
import * as T3Connect from "./T3Connect.ts";
import * as T3Server from "./T3Server.ts";
import * as CloudAuth from "./CloudAuth.ts";
import * as Environments from "./Environments.ts";
import * as MediaReader from "./MediaReader.ts";
import * as SystemSpeech from "./SystemSpeech.ts";
import * as Microphone from "./Microphone.ts";
import * as SpeechPrewarm from "./SpeechPrewarm.ts";
import * as UploadTransport from "./UploadTransport.ts";
import * as AttachmentUploads from "./AttachmentUploads.ts";
import * as BrowserProfileReporter from "./BrowserProfileReporter.ts";
import * as ClientErrorReporter from "./ClientErrorReporter.ts";
import * as ClientErrors from "./ClientErrors.ts";
import * as TelemetryFleet from "./TelemetryFleet.ts";
import * as EnvironmentServices from "./EnvironmentServices.ts";
import * as DesktopHost from "./DesktopHost.ts";
import * as DesktopShell from "./desktop/DesktopShell.ts";
import * as DesktopPreviewHost from "./desktop/DesktopPreviewHost.ts";
import * as PortForwards from "./desktop/PortForwards.ts";
import * as SnapShots from "./desktop/SnapShots.ts";
import * as UpdateEverything from "./desktop/UpdateEverything.ts";
import * as UpdateFleet from "./desktop/UpdateFleet.ts";
import * as UpdateTracks from "./desktop/UpdateTracks.ts";
import { AccountPageRoots } from "../components/clerk/accountPages.ts";

/**
 * Every live service. The app-wide ones talk to the primary environment, the page's own
 * server; `EnvironmentServices` builds the thread services for any other environment.
 */
const settingsCore = SettingsCoreApi.layer.pipe(Layer.provideMerge(ServerSettingsApi.layer));
const telemetryFleet = TelemetryFleet.layer.pipe(Layer.provide(settingsCore));

/**
 * The browser pieces the services use: the microphone, the XHR that uploads attachments, and the
 * reads behind media actions.
 */
const browserPlatform = Layer.mergeAll(
  Microphone.layerBrowser,
  UploadTransport.layerXhr,
  MediaReader.layerBrowser,
  SystemSpeech.layerBrowser,
  ClientErrors.layerBrowser,
);

/**
 * The app runs `layer`, on the browser's microphone and uploads. This is the same composition on
 * another `Environments` and platform, for Play tests: fake hosts and a fake microphone.
 */
export const layerOnPlatform = <A, E, R, P, PE, PR>(
  environments: Layer.Layer<A, E, R>,
  platform: Layer.Layer<P, PE, PR>,
) =>
  Layer.mergeAll(
    AppClock.layer,
    T3Server.layer,
    ThreadApi.layer,
    ComposerApi.layer,
    SidebarApi.layer,
    settingsCore,
    SettingsAgentsApi.layer,
    SettingsDataAcrossEnvironments.layer.pipe(Layer.provide(SettingsDataApi.layer)),
    FilesApi.layer,
    PreviewApi.layer,
    SourceControlAcrossEnvironments.layer.pipe(Layer.provide(SourceControlApi.layer)),
    WorkflowsApi.layer,
    OnboardingApi.layer.pipe(Layer.provide(settingsCore)),
    ReadAloud.layer.pipe(Layer.provide(settingsCore)),
    BrowserProfileReporter.layer.pipe(Layer.provide(settingsCore)),
    telemetryFleet,
    ClientErrorReporter.layer.pipe(Layer.provide(telemetryFleet)),
    DeviceApi.layer,
    LinkedThreadsApi.layer,
    LinkedThreadViews.layer,
    LinkedEnvironments.layer,
    ProjectFavicons.layer,
    T3Connect.layer,
    DesktopHost.layer,
    AccountPageRoots.layer.pipe(Layer.provide(Layer.mergeAll(T3Connect.layer, DesktopHost.layer))),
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
    Layer.provideMerge(AttachmentUploads.layer),
    Layer.provideMerge(environments),
    Layer.provideMerge(Layer.merge(platform, SpeechPrewarm.layer)),
    Layer.provideMerge(CloudAuth.layer),
  );

export const layer = layerOnPlatform(Environments.layer, browserPlatform);
