import type { ProjectFaviconTarget } from "@t3tools/client-runtime/project-favicon-cache";
import { ProjectFaviconUrls } from "@t3tools/client-runtime/state/assets";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/** The saved-icon cache loads with the first icon shown, not with the app. */
export const lazyCachedProjectFavicon = (
  target: ProjectFaviconTarget,
  urls: Stream.Stream<string | null>,
): Stream.Stream<string | null> =>
  Stream.unwrap(
    Effect.map(
      Effect.promise(() => import("../lib/projectFaviconCache.ts")),
      ({ cachedProjectFavicon, projectFaviconCache }) =>
        cachedProjectFavicon(projectFaviconCache, target, urls),
    ),
  );

/** A checkout whose icon to read: the caller's key for it, its environment and its folder. */
export const FaviconTarget = Schema.Struct({
  id: Schema.String,
  environmentId: EnvironmentId,
  cwd: Schema.String,
  /** The project's chosen icon file; absent or null lets the server find one. */
  faviconPath: Schema.optional(Schema.NullOr(Schema.String)),
});
export type FaviconTarget = typeof FaviconTarget.Type;

/** Icon URLs by the key each caller chose for its project; null shows the monogram. */
export type Favicons = Readonly<Record<string, string | null>>;

/**
 * Project icon URLs from client-runtime's shared favicon service, so the sidebar, thread header
 * and settings ask the server once per environment and folder, each shown from its saved copy
 * until the server answers.
 */
export class ProjectFavicons extends Context.Service<
  ProjectFavicons,
  {
    /** Every target's URL once all have reported, then on each change. */
    readonly stream: (targets: ReadonlyArray<FaviconTarget>) => Stream.Stream<Favicons>;
  }
>()("@t3tools/web-effect/services/ProjectFavicons") {}

const make = Effect.gen(function* () {
  const faviconUrls = yield* ProjectFaviconUrls.ProjectFaviconUrls;
  const stream = (targets: ReadonlyArray<FaviconTarget>): Stream.Stream<Favicons> => {
    if (targets.length === 0) return Stream.empty;
    const urls = targets.map(({ id, environmentId, cwd, faviconPath }) => {
      const target = { environmentId, cwd, faviconPath: faviconPath ?? null };
      return lazyCachedProjectFavicon(target, faviconUrls.changes(target)).pipe(
        Stream.map((url) => [id, url] as const),
      );
    });
    return Stream.mergeAll(urls, { concurrency: "unbounded" }).pipe(
      Stream.mapAccum(
        (): Record<string, string | null> => ({}),
        (found, [id, url]) => {
          const next = { ...found, [id]: url };
          return [next, Object.keys(next).length === targets.length ? [next] : []] as const;
        },
      ),
    );
  };
  return ProjectFavicons.of({ stream });
});

export const layer = Layer.effect(ProjectFavicons, make);
