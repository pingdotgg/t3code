import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CompanyBrain from "../companyBrain/CompanyBrain.ts";
import * as CompanyBrainSource from "../companyBrain/CompanyBrainSource.ts";
import * as CompanyChannels from "../companyChannels/CompanyChannels.ts";
import * as MailTransport from "../companyChannels/MailTransport.ts";
import * as Connectors from "../connectors/Connectors.ts";
import * as SignInCallbackRoute from "../connectors/signInCallbackRoute.ts";
import * as HostedSite from "../muse/HostedSite.ts";
import * as MuseBridge from "../muse/MuseBridge.ts";
import * as MuseRoutes from "../muse/museRoutes.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as ArtifactFrameRoute from "./artifacts/artifactFrameRoute.ts";
import * as ArtifactShareRoutes from "./artifacts/artifactShareRoutes.ts";
import * as ArtifactShares from "./artifacts/ArtifactShares.ts";
import * as ArtifactStore from "./artifacts/ArtifactStore.ts";
import * as ConnectorGuard from "./connectors/ConnectorGuard.ts";
import * as DecisionQueueStore from "./policy/DecisionQueueStore.ts";
import * as PolicyKernelService from "./policy/PolicyKernelService.ts";
import * as ThreadNotices from "./ThreadNotices.ts";
import * as MachineTunnelHub from "./team/MachineTunnelHub.ts";
import * as MultiplayerThreadsService from "./team/MultiplayerThreadsService.ts";
import * as teamHttpRoutes from "./team/teamHttpRoutes.ts";
import * as TeamMeshService from "./team/TeamMeshService.ts";
import * as WebsiteAccessService from "./websiteAccess/WebsiteAccessService.ts";
import * as WebsiteActionExecutor from "./websiteAccess/WebsiteActionExecutor.ts";
import * as WebsiteGrantStore from "./websiteAccess/WebsiteGrantStore.ts";

/** T4's HTTP routes: connector sign-ins, Muse's worker API, the page editor's frame, share links, team mesh. */
export const layerRoutes = Layer.mergeAll(
  SignInCallbackRoute.layer,
  MuseRoutes.layer,
  ArtifactFrameRoute.layer,
  ArtifactShareRoutes.layer,
  teamHttpRoutes.layer,
);

/** Multiplayer team mesh, reverse proxy tunnel hub, and live thread collaboration services. */
export const layerTeamServices = TeamMeshService.layer.pipe(
  Layer.provideMerge(MachineTunnelHub.layer),
  Layer.provideMerge(MultiplayerThreadsService.layer),
);

/** Lets hosted agents read approved sites through the server's browser. */
export const layerHostedSites = Layer.effectDiscard(
  Effect.gen(function* () {
    const browser = yield* ServerBrowser.ServerBrowser;
    const sites = yield* HostedSite.HostedSite;
    if (browser.readHostedSite) yield* sites.bind(browser.readHostedSite);
  }),
);

/** Shared by the Company hub (WebSocket), agents (/mcp) and Muse itself (/api/muse). */
export const layerServices = CompanyChannels.layer.pipe(
  Layer.provide(MailTransport.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      ArtifactShares.layer.pipe(Layer.provideMerge(ArtifactStore.layer)),
      ConnectorGuard.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Connectors.layer,
            PolicyKernelService.layer.pipe(Layer.provide(DecisionQueueStore.layer)),
            ThreadNotices.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  ProjectionStore.layer,
                  RuntimeLayer.layerEventSink,
                  IdAllocator.layer,
                ),
              ),
            ),
          ),
        ),
      ),
      WebsiteAccessService.layer.pipe(
        Layer.provide(WebsiteGrantStore.layer),
        Layer.provide(WebsiteActionExecutor.layerPreviewBroker),
      ),
    ),
  ),
  Layer.provideMerge(MuseBridge.layer),
  Layer.provideMerge(CompanyBrain.layer),
  Layer.provideMerge(CompanyBrainSource.layer),
);
