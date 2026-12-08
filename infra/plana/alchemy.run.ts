// @effect-diagnostics anyUnknownInErrorContext:off layerMergeAllWithDependencies:off - Alchemy provider helpers expose framework-owned any requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Infisical from "@alchemy.run/infisical";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
import * as Secrets from "alchemy/Secrets";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as PlanaAiGateway from "./src/aiGateway.ts";
import * as PlanaDbResources from "./src/db.ts";
import * as PolicyWorker from "./src/worker.ts";

export default Alchemy.Stack(
  "PlanaPolicy",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Drizzle.providers(), Planetscale.providers()),
    state: Cloudflare.state(),
    // Infisical EU project (`plana-policy-d-yib`) supplies stage secrets; `.env` overrides locally.
    secrets: [
      Infisical.Secrets(({ stage }) => ({
        project: "plana-policy-d-yib",
        environment: stage === "prod" ? "prod" : stage === "staging" ? "staging" : "dev",
        path: "/",
      })),
      Secrets.DotEnv(),
    ],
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
