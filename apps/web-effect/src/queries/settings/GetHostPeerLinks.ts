import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as Query from "effect/ui/Query";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AgentsPeerLinksTag } from "../../domain/settings/AgentsModel.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { environmentRouter } from "../environment.ts";

/** The links one environment holds to others, read on that environment, as apps/web's peerLinkEnvironment.list. */
export class GetHostPeerLinks extends Query.Service<GetHostPeerLinks>()(
  "settings-agents/GetHostPeerLinks",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Array(PeerLinkSummary),
    error: SettingsAgentsApi.SettingsAgentsError,
    staleTime: "30 seconds",
    tags: [AgentsPeerLinksTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsAgentsApi.SettingsAgentsApi>();
      return ({ environmentId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(SettingsAgentsApi.SettingsAgentsApi, (api) => api.peerLinkSummaries),
        );
    }),
  );
}
