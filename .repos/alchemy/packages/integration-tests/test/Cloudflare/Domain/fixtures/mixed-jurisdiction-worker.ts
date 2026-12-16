import * as Cloudflare from "@alchemy.run/cloudflare";
import * as DomainCloudflare from "@alchemy.run/domain/Cloudflare";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Audit, Billing } from "./isolation.ts";

/** Billing kept in the EU and Audit unrestricted, on one Worker. */
export default class DomainMixedJurisdictionWorker extends Cloudflare.Worker<DomainMixedJurisdictionWorker>()(
  "DomainMixedJurisdictionWorker",
  { main: import.meta.url },
  Effect.succeed({}).pipe(
    Effect.provide(
      Layer.mergeAll(
        Billing.layer(Layer.empty).pipe(
          Layer.provide(DomainCloudflare.layerDurableObjects({ jurisdiction: "eu" })),
        ),
        Audit.layer(Layer.empty).pipe(Layer.provide(DomainCloudflare.layerDurableObjects())),
      ),
    ),
  ),
) {}
