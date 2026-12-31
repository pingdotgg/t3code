import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Incidents from "./Incidents.ts";
import * as PageCache from "./PageCache.ts";
import * as PublicSite from "./publicSite.ts";
import * as Resources from "./resources.ts";
import * as Uptime from "./Uptime.ts";

export class PublicWorker extends Cloudflare.Worker<PublicWorker, {}>()("Public") {}

export const layer = PublicWorker.make(
  Resources.StatusDeployment.pipe(
    Effect.map(({ publicDomain }) => ({
      main: import.meta.filename,
      compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
      domain: publicDomain,
      workersDev: false,
    })),
  ),
  Effect.gen(function* () {
    const database = yield* Cloudflare.D1.QueryDatabase(yield* Resources.Database);
    const { adminDomain } = yield* Resources.StatusDeployment;
    const runtime = Layer.mergeAll(Incidents.layer, Uptime.layer).pipe(
      Layer.provide(SQL.D1Layer(database)),
      Layer.merge(PageCache.layer),
    );
    return {
      fetch: PublicSite.handle({ adminUrl: `https://${adminDomain}/` }).pipe(
        Effect.provide(runtime),
      ),
    };
  }).pipe(Effect.provide(Cloudflare.D1.QueryDatabaseBinding)),
);

export default layer;
