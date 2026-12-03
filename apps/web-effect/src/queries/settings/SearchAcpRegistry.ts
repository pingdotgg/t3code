import { Query } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsAcpAgent } from "../../domain/settings/AgentsProvidersModel.ts";

export class SearchAcpRegistry extends Query.Service<SearchAcpRegistry>()(
  "settings-agents/SearchAcpRegistry",
  {
    args: { query: Schema.String },
    success: Schema.Array(AgentsAcpAgent),
    error: Schema.String,
    staleTime: "5 minutes",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ query }) =>
        api
          .searchAcpRegistry(query)
          .pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}
