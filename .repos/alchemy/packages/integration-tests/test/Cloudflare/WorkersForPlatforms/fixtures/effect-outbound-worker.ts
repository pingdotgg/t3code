import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { OutboundParams } from "./shared.ts";

/**
 * Effect-native outbound Worker: answers a user Worker's `fetch()` with the
 * URL it asked for and the `tenant` of the dispatch it came through, read
 * with `OutboundParameters`.
 */
export default class WfpEffectOutboundWorker extends Cloudflare.Worker<WfpEffectOutboundWorker>()(
  "WfpEffectOutboundWorker",
  { main: import.meta.filename },
  Effect.gen(function* () {
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const { tenant } =
          yield* Cloudflare.WorkersForPlatforms.OutboundParameters<OutboundParams>();
        return yield* HttpServerResponse.json({
          seen: request.url,
          tenant,
          via: "effect",
        });
      }),
    };
  }),
) {}
