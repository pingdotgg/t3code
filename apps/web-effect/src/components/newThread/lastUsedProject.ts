import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Subscription from "effect/ui/Subscription";

import { storedJson } from "../../lib/storage.ts";
import type { AppRoute } from "../../routes.ts";
import { draftSessionProject } from "../sidebar/draftSessions.ts";

/** apps/web's LAST_USED_PROJECT_STORAGE_KEY: the scoped key of the project last on screen. */
const LastUsedProject = storedJson("t3code:last-used-project:v1", Schema.NullOr(Schema.String));

interface ProjectRef {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/** The project of the thread or draft the route shows, as apps/web's SnapShotCoordinator reads it. */
export const routeProjectOf = (
  route: AppRoute,
  thread: ProjectRef | null,
  primaryEnvironmentId: EnvironmentId | null,
): ProjectRef | null => {
  if (thread !== null) return thread;
  if (route._tag === "Draft") return draftSessionProject(route.params.draftId);
  if (route._tag === "NewThread" && route.search.project !== undefined) {
    const environmentId = route.search.env ?? primaryEnvironmentId;
    return environmentId === null ? null : { environmentId, projectId: route.search.project };
  }
  return null;
};

/** Saves the project's scoped key, leaving storage alone when it already names it. */
export const saveLastUsedProject = (key: string) =>
  Effect.flatMap(LastUsedProject.get, (stored) =>
    Option.getOrNull(stored) === key ? Effect.void : LastUsedProject.set(key),
  );

/** apps/web records the project on screen whenever it changes, for the next new thread. */
export const rememberLastUsedProject = (project: ProjectRef | null) =>
  project !== null &&
  Subscription.make("last-used-project", scopedProjectKey(project), (key) =>
    Stream.fromEffect(saveLastUsedProject(key)).pipe(Stream.drain),
  );

/**
 * apps/web's resolveDefaultProjectRef, first step: the last used project while it is listed and
 * not archived; undefined leaves the choice to the first project.
 */
export const lastUsedProjectOf = <
  P extends {
    readonly id: ProjectId;
    readonly environmentId: EnvironmentId;
    readonly archived?: boolean | undefined;
  },
>(
  projects: ReadonlyArray<P>,
): P | undefined => {
  const key = Option.getOrNull(LastUsedProject.read());
  return key === null
    ? undefined
    : projects.find(
        (project) =>
          project.archived !== true &&
          scopedProjectKey({ environmentId: project.environmentId, projectId: project.id }) === key,
      );
};
