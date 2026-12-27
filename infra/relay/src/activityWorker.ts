import * as Alchemy from "alchemy";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ActivityAccountObject from "./activity/ActivityAccountObject.ts";
import * as PermissionWatermarkObject from "./activity/PermissionWatermarkObject.ts";
import * as PushTokenOwnerObject from "./activity/PushTokenOwnerObject.ts";
import { RELAY_WORKER_OBSERVABILITY } from "./deploymentConfig.ts";
import { RelayObservability } from "./observability.ts";

/**
 * Hosts the activity objects. It must never get a Hyperdrive binding: activity that can't reach the
 * Connect database can't hold up sign-in. See docs/internals/19_connect-activity.md.
 */
export class Activity extends Cloudflare.Worker<
  Activity,
  {},
  | ActivityAccountObject.ActivityAccountObject
  | PermissionWatermarkObject.PermissionWatermarkObject
  | PushTokenOwnerObject.PushTokenOwnerObject
>()("Activity") {}

export const layer = Activity.make(
  {
    main: import.meta.filename,
    compatibility: { date: "2026-05-22", flags: ["nodejs_compat"] },
    // Only the relay calls it, through its object bindings.
    workersDev: false,
    observability: RELAY_WORKER_OBSERVABILITY,
  },
  Effect.gen(function* () {
    yield* ActivityAccountObject.ActivityAccountObject;
    yield* PermissionWatermarkObject.PermissionWatermarkObject;
    yield* PushTokenOwnerObject.PushTokenOwnerObject;
    return { fetch: Effect.succeed(HttpServerResponse.empty({ status: 404 })) };
  }).pipe(
    Effect.provide(
      Layer.empty.pipe(
        Layer.provideMerge(ActivityAccountObject.layer),
        Layer.provideMerge(PermissionWatermarkObject.layer),
        Layer.provideMerge(PushTokenOwnerObject.layer),
        Layer.provideMerge(
          Alchemy.Telemetry.layer(Layer.succeed(HttpMiddleware.TracerDisabledWhen)(() => true)),
        ),
        Layer.provideMerge(
          Layer.unwrap(
            Effect.map(RelayObservability, (observability) =>
              Axiom.Telemetry({
                serviceName: "t3code-relay-activity",
                token: observability.workerIngestToken,
                traces: observability.traces,
              }),
            ),
          ),
        ),
      ),
    ),
  ),
);

export default layer;
