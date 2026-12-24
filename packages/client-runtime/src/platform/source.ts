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
    /**
     * The host refused this registration's credential, so a source that signs in itself can do so
     * again. `requested` means the user asked to reconnect. Succeeds with `true` when the next
     * connection attempt already waits for the new credential, without a new registration.
     */
    readonly credentialRefused?: (
      registration: PlatformConnectionRegistration,
      options: { readonly requested: boolean },
    ) => Effect.Effect<boolean>;
  }
>()("@t3tools/client-runtime/platform/source/PlatformConnectionSource") {}
