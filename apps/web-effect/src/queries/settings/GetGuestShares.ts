import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { GuestShareListResult } from "@t3tools/contracts/guestShare";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import { SidebarApi, SidebarError } from "../../services/SidebarApi.ts";
import { environmentRouter } from "../environment.ts";

/**
 * apps/web serverEnvironment.guestShares: an environment's threads with a guest link that still
 * works. The host leaves out expired links by its own clock, so an open list only asks again.
 */
export class GetGuestShares extends Query.Service<GetGuestShares>()("settings/GetGuestShares", {
  args: { environmentId: EnvironmentId },
  success: GuestShareListResult.fields.shares,
  error: SidebarError,
  staleTime: "0 seconds",
  refetchInterval: "30 seconds",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SidebarApi>();
      return ({ environmentId }) =>
        route.effect(
          environmentId,
          Effect.flatMap(SidebarApi, (api) => api.guestShares),
        );
    }),
  );
}
