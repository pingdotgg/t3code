import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import { CloudAuth, CloudAuthState } from "../../services/CloudAuth.ts";

/** T3 Connect's sign-in state: the latest, then each change. */
export class LiveCloudAuth extends Query.StreamService<LiveCloudAuth>()("cloud/LiveCloudAuth", {
  success: CloudAuthState,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const auth = yield* CloudAuth;
      return () => auth.state;
    }),
  );
}
