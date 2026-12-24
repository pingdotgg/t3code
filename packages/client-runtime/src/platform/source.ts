import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

import type {
  ConnectionCredential,
  PlatformConnectionRegistration,
} from "../connection/catalog.ts";

export interface RefusedPlatformBearer {
  readonly connectionId: string;
  readonly credential: ConnectionCredential;
  /** The host named a revoked session, which someone may have revoked on purpose. */
  readonly revoked: boolean;
  /** A person asked to reconnect; false when the connection only reports its own failure. */
  readonly requested: boolean;
}

export class PlatformConnectionSource extends Context.Service<
  PlatformConnectionSource,
  {
    // Each emission is the full current set of platform-managed environments
    // (the primary local environment plus any desktop-local backends running
    // alongside it).
    readonly registrations: Stream.Stream<ReadonlyArray<PlatformConnectionRegistration>>;
    /** The host refused a bearer from `registrations`; a source that can sign in again does so. */
    readonly bearerRefused?: (refused: RefusedPlatformBearer) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/platform/source/PlatformConnectionSource") {}
