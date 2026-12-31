import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AdminWorker from "./src/adminWorker.ts";
import * as PublicWorker from "./src/publicWorker.ts";

export default Alchemy.Stack(
  "T3Status",
  {
    providers: Cloudflare.providers(),
    // Holds no secrets, so it needs neither the state key nor AWS credentials to deploy.
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const page = yield* PublicWorker.PublicWorker;
    const admin = yield* AdminWorker.AdminWorker;
    return { url: page.url, adminUrl: admin.url };
  }).pipe(Effect.provide(Layer.mergeAll(PublicWorker.layer, AdminWorker.layer))),
);
