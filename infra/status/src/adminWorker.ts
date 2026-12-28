import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as AdminSite from "./adminSite.ts";
import * as Incidents from "./Incidents.ts";
import * as Resources from "./resources.ts";

export class AdminWorker extends Cloudflare.Worker<AdminWorker, {}>()("Admin") {}

/** Anyone who can read mail at one of these domains may post. */
const MAINTAINER_DOMAINS = ["ping.gg", "t3.tools"];

/**
 * A Worker of its own, so Access covers every address it has and the public Worker has no code
 * that writes.
 */
export const layer = AdminWorker.make(
  Resources.StatusDeployment.pipe(
    Effect.map(({ adminDomain }) => ({
      main: import.meta.filename,
      compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
      domain: adminDomain,
      workersDev: false,
      access: {
        name: "T3 Code status admin",
        // Long enough that nobody has to find a login code in the middle of an outage.
        sessionDuration: "168h",
        policies: [
          {
            name: "Maintainers",
            decision: "allow" as const,
            include: MAINTAINER_DOMAINS.map((emailDomain) => ({ emailDomain })),
          },
        ],
      },
      dev: { port: 1338, access: { aud: "dev", identity: { email: "dev@example.com" } } },
    })),
  ),
  Effect.gen(function* () {
    const database = yield* Cloudflare.D1.QueryDatabase(yield* Resources.Database);
    const runtime = Incidents.layer.pipe(
      Layer.provide(Layer.effect(Incidents.Database, database.raw)),
    );
    return {
      fetch: Effect.gen(function* () {
        const request = yield* Cloudflare.Workers.Request;
        const access = yield* Cloudflare.Access.Context;
        const identity = access && (yield* access.getIdentity());
        return HttpServerResponse.fromWeb(yield* AdminSite.handle(request, identity?.email));
      }).pipe(Effect.provide(runtime)),
    };
  }).pipe(Effect.provide(Cloudflare.D1.QueryDatabaseBinding)),
);

export default layer;
