import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type { PlatformConnectionRegistration } from "../connection/catalog.ts";

export class PlatformConnectionSource extends Context.Service<
  PlatformConnectionSource,
  {
    // Each emission is the full current set of platform-managed environments
    // (the primary local environment plus any desktop-local backends running
    // alongside it).
    readonly registrations: Stream.Stream<ReadonlyArray<PlatformConnectionRegistration>>;
    /** The host refused this bearer, so a source that issued it must stop emitting it. */
    readonly bearerRejected?: (connectionId: string, token: string) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/platform/source/PlatformConnectionSource") {}
