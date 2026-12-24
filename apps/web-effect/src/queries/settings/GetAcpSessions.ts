import * as Query from "effect/ui/Query";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsAcpSessions } from "../../domain/settings/AgentsProvidersModel.ts";

export const AgentsAcpSessionsTag = Query.Tag("settings-agents/acp-sessions");

/** An ACP agent's native sessions in one project, a page per "Load more". */
export class GetAcpSessions extends Query.InfiniteService<GetAcpSessions>()(
  "settings-agents/GetAcpSessions",
  {
    args: {
      environmentId: Schema.NullOr(EnvironmentId),
      instanceId: ProviderInstanceId,
      projectId: ProjectId,
    },
    page: AgentsAcpSessions,
    items: (page) => page.sessions,
    key: (session) => session.sessionId,
    error: SettingsAgentsApi.SettingsAgentsError,
    cursor: Schema.String,
    next: (page) => Option.fromNullishOr(page.nextCursor),
    staleTime: "30 seconds",
    tags: [AgentsAcpSessionsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ instanceId, projectId }, cursor) =>
        api.listAcpSessions({ instanceId, projectId, cursor: Option.getOrUndefined(cursor) });
    }),
  );
}
