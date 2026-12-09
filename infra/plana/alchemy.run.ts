// @effect-diagnostics anyUnknownInErrorContext:off layerMergeAllWithDependencies:off - Alchemy provider helpers expose framework-owned any requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as PlanaAiGateway from "./src/aiGateway.ts";
import * as PlanaDbResources from "./src/db.ts";
import { planaStackSecrets } from "./src/stackSecrets.ts";
import * as PolicyWorker from "./src/worker.ts";

export default Alchemy.Stack(
  "PlanaPolicy",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Drizzle.providers(), Planetscale.providers()),
    state: Cloudflare.state(),
    secrets: planaStackSecrets("/"),
  },
  Effect.gen(function* () {
    const db = yield* PlanaDbResources.PlanaDatabase;
    const hyperdrive = yield* PlanaDbResources.PlanaHyperdrive;
    const aiGateway = yield* PlanaAiGateway.PlanaAiGateway;
    const aiGatewayProviderKeys = yield* PlanaAiGateway.PlanaAiGatewayProviderKeys;
    const api = yield* PolicyWorker.PolicyApi;

    return {
      databaseName: db.database.name,
      databaseBranchName: db.branch?.name ?? "main",
      hyperdriveName: hyperdrive.name,
      aiGatewayId: aiGateway.gatewayId,
      aiGatewayProviders: aiGatewayProviderKeys.map(({ provider }) => provider.providerSlug),
      workerName: api.workerName,
      url: api.url,
    };
  }).pipe(Effect.provide(PolicyWorker.layer)),
);
