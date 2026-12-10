// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned any requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

import * as PlanaAiGateway from "./src/aiGateway.ts";
import { planaStackSecrets } from "./src/stackSecrets.ts";
import * as PolicyWorker from "./src/worker.ts";

export default Alchemy.Stack(
  "PlanaPolicy",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
    secrets: planaStackSecrets("/"),
  },
  Effect.gen(function* () {
    const aiGateway = yield* PlanaAiGateway.PlanaAiGateway;
    yield* PlanaAiGateway.PlanaAiGatewayAnthropicKey;
    const api = yield* PolicyWorker.PolicyApi;

    return {
      aiGatewayId: aiGateway.gatewayId,
      aiGatewayProviders: ["anthropic"],
      workerName: api.workerName,
      url: api.url,
    };
  }).pipe(Effect.provide(PolicyWorker.layer)),
);
