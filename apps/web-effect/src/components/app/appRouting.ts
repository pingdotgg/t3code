import { visibilityParentKey } from "@t3tools/client-runtime/state/thread-tag-filter";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import { EnvironmentThreads } from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  approveAgentRouteEnabled,
  connectCliAuthRoutesEnabled,
  expectsPrimaryEnvironment,
} from "../../cloud/hostedApp.ts";
import { AppRoute } from "../../routes.ts";
import type { EnvironmentEntry } from "../../services/Environments.ts";

/** Where a route that only exists to forward goes, as apps/web's `beforeLoad` redirects. */
export function redirectOf(route: AppRoute): AppRoute | null {
  switch (route._tag) {
    // T3 Connect routes only exist on the hosted app; elsewhere apps/web sends them home.
    case "ConnectCli":
      return connectCliAuthRoutesEnabled() ? null : AppRoute.Home();
    case "ApproveAgent":
      return approveAgentRouteEnabled() ? null : AppRoute.Home();
    // With no primary there is nothing to pair with here; a hosted pairing link adds a backend.
    case "Pair":
      return expectsPrimaryEnvironment() || route.search.host !== undefined
        ? null
        : AppRoute.Home();
    case "LegacyEnvironmentThread":
      return AppRoute.EnvironmentThread({ params: route.params, search: route.search });
    // apps/web's settings index opens General.
    case "Settings":
      return AppRoute.SettingsSection({ params: { section: "general" }, search: {} });
    // apps/web's validateSettingsRouteSearch: a link naming only an environment scopes to it.
    case "SettingsSection": {
      const { environmentId, machine, project } = route.search;
      return environmentId === undefined || machine !== undefined || project !== undefined
        ? null
        : AppRoute.SettingsSection({
            params: route.params,
            search: { ...route.search, machine: environmentId },
          });
    }
    case "ProjectLanding":
      return AppRoute.SettingsSection({
        params: { section: "projects" },
        search: { project: route.params.projectKey },
      });
    default:
      return null;
  }
}

/**
 * apps/web's unreachable thread route: once the registry has reported, a thread on an
 * environment this app has no enabled connection to. Lists leave some threads out, and only a
 * live list proves one is gone, so a saved conversation the list left out still opens.
 */
export const environmentUnreachable = (
  environments: ReadonlyArray<EnvironmentEntry>,
  thread: ScopedThreadRef,
  unlisted: Pick<UnlistedThread, "environmentId" | "threadId" | "status"> | null,
) => {
  if (environments.length === 0) return false;
  if (
    unlisted?.status === "ready" &&
    unlisted.environmentId === thread.environmentId &&
    unlisted.threadId === thread.threadId
  ) {
    return false;
  }
  const env = environments.find((entry) => entry.environmentId === thread.environmentId);
  return env === undefined || env.enabled === false;
};

/** A thread the shells do not list (paged out, or not there at all), read from its own load. */
export const UnlistedThread = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  status: Schema.Literals(["loading", "ready", "missing", "failed"]),
  projectId: Schema.NullOr(ProjectId),
  title: Schema.NullOr(Schema.String),
  /** Why its load failed, while `failed`. */
  error: Schema.NullOr(Schema.String),
  /** client-runtime's visibilityParentKey: the thread whose tag filter it follows, if any. */
  visibilityParent: Schema.NullOr(Schema.String),
});
export type UnlistedThread = typeof UnlistedThread.Type;

/**
 * apps/web's resolveThreadRouteRenderState for an unlisted thread. EnvironmentThreads is the
 * app root's; play tests run without it and so never resolve.
 */
export const unlistedThreadStates = (ref: ScopedThreadRef): Stream.Stream<UnlistedThread> =>
  Stream.unwrap(
    Effect.map(
      Effect.all([
        Effect.serviceOption(EnvironmentThreads.EnvironmentThreads),
        Effect.serviceOption(EnvironmentShells.EnvironmentShells),
      ]),
      ([threads, shells]) =>
        Option.match(threads, {
          onNone: () => Stream.empty,
          onSome: (service) =>
            Stream.zipLatest(
              service.changes(ref),
              Option.match(shells, {
                onNone: () => Stream.make(undefined),
                onSome: (shells) =>
                  shells.changes(ref.environmentId).pipe(
                    Stream.map((shell) => shell.removedAt.get(ref.threadId)),
                    Stream.changes,
                  ),
              }),
            ).pipe(
              Stream.map(([state, removedAt]): UnlistedThread => {
                const thread = Option.getOrNull(Option.map(state.data, (data) => data.thread));
                const error = Option.getOrNull(state.error)?.message ?? null;
                // The list can hear of a removal before this load does, as after a replaced connection.
                const removed = removedAt !== undefined && state.sequence <= removedAt;
                const status =
                  state.status === "deleted" || removed
                    ? "missing"
                    : thread === null
                      ? error === null
                        ? "loading"
                        : "failed"
                      : thread.deletedAt !== null || thread.archivedAt !== null
                        ? "missing"
                        : "ready";
                return {
                  environmentId: ref.environmentId,
                  threadId: ref.threadId,
                  status,
                  projectId: thread?.projectId ?? null,
                  title: thread?.title ?? null,
                  error: status === "failed" ? error : null,
                  visibilityParent:
                    thread === null ? null : visibilityParentKey(ref.environmentId, thread),
                };
              }),
              Stream.changesWith(
                (a, b) =>
                  a.status === b.status &&
                  a.projectId === b.projectId &&
                  a.title === b.title &&
                  a.error === b.error &&
                  a.visibilityParent === b.visibilityParent,
              ),
            ),
        }),
    ),
  );

/**
 * apps/web's resolveWindowTitle: `project / thread` on desktop, where the OS already shows the
 * app, with the app name appended in browser tabs. The screen-reader form leads with the thread's
 * status, then the thread, then the project, since a screen reader reads from the start.
 */
export function windowTitle(input: {
  readonly appName: string;
  readonly projectTitle: string | null;
  readonly threadTitle: string | null;
  readonly screenReader?: { readonly threadStatus: string | null };
  readonly desktop: boolean;
}): string {
  const thread = input.threadTitle?.trim() ?? "";
  const status = input.screenReader?.threadStatus;
  if (thread === "") return status ? `${status}: ${input.appName}` : input.appName;
  const project = input.projectTitle?.trim() ?? "";
  const context =
    project === ""
      ? thread
      : input.screenReader
        ? `${thread} - ${project}`
        : `${project} / ${thread}`;
  const title = status ? `${status}: ${context}` : context;
  return input.desktop ? title : `${title} - ${input.appName}`;
}
