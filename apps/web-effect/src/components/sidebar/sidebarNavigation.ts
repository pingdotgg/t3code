import * as Command from "effect/ui/Command";
import * as Router from "effect/ui/Router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { AppRoute } from "../../routes.ts";

/**
 * `chat.newWithoutProject`: a new-thread draft in `environmentId`'s scratch project; without one,
 * the new-thread view starts on the primary.
 */
export const startWithoutProject = (environmentId: EnvironmentId | null | undefined) =>
  Router.push(
    AppRoute,
    AppRoute.NewThread({
      search: { noProject: "true", ...(environmentId ? { env: environmentId } : {}) },
    }),
  ).pipe(Command.asNoop);
