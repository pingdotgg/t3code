import { Command, Router } from "@effect/ui";
import type { EnvironmentId } from "@t3tools/contracts";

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
