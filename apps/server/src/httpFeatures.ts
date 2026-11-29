import * as SpeechSynthesisStreams from "./speech/synthesisStreams.ts";
import { EnvironmentFeaturesHttpApi } from "@t3tools/contracts/environmentHttpFeatures";
import * as Layer from "effect/Layer";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as AuthHttp from "./auth/http.ts";
import * as ServerHttp from "./http.ts";
import * as OrchestrationHttp from "./orchestration-v2/http.ts";
import * as PullRequestHttp from "./pullRequest/http.ts";
import * as ProjectHttp from "./project/http.ts";
import * as SpeechHttp from "./speech/http.ts";
import * as SpeechStream from "./speech/stream.ts";
import * as WebhookRoute from "./scheduledTasks/webhookRoute.ts";
import * as RelayDeliveryProof from "./scheduledTasks/RelayDeliveryProof.ts";
import * as GuestHttp from "./guest/http.ts";
import * as LinkThreadHttp from "./peer/linkThreadHttp.ts";
import * as DeviceHubProxy from "./device/DeviceHubProxy.ts";
import * as ServerBrowserStream from "./preview/ServerBrowserStream.ts";
import * as PreviewTunnel from "./preview/PreviewTunnel.ts";

export const layer = Layer.mergeAll(
  HttpApiBuilder.layer(EnvironmentFeaturesHttpApi).pipe(
    Layer.provide(OrchestrationHttp.layer),
    Layer.provide(PullRequestHttp.layer),
    Layer.provide(ProjectHttp.layer),
    Layer.provide(SpeechHttp.speechHttpApiLayer),
    Layer.provide(WebhookRoute.layer.pipe(Layer.provide(RelayDeliveryProof.layer))),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provide(ServerHttp.layerApiBodyLimit),
  ),
  ServerHttp.layerAssetRoute,
  ServerHttp.layerAttachmentUploadRoute,
  GuestHttp.layer,
  LinkThreadHttp.layer,
  DeviceHubProxy.layer,
  ServerBrowserStream.routeLayer,
  PreviewTunnel.routeLayer,
  SpeechStream.speechStreamRouteLayer,
  SpeechSynthesisStreams.speechSynthesisAudioRouteLayer,
);
