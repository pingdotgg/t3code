import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

type ThreadFindText = typeof import("@t3tools/shared/threadFindText");

// Find's searchable text comes from the full markdown pipeline (unified, rehype-raw and parse5),
// which nothing else at startup needs, so it loads when a thread is first searched.
let loaded: ThreadFindText | null = null;
let loading: Promise<ThreadFindText> | undefined;

/** Find's text extraction, once `LoadThreadFindText` has loaded it. */
export const threadFindText = (): ThreadFindText | null => loaded;

/** Loads find's text extraction once; story tests, which stub the query, await it up front. */
export const preloadThreadFindText = (): Promise<ThreadFindText> =>
  (loading ??= import("@t3tools/shared/threadFindText").then((module) => {
    loaded = module;
    return module;
  }));

/** Loads find's text extraction; true once `threadFindText` returns it. */
export class LoadThreadFindText extends Query.Service<LoadThreadFindText>()(
  "thread/LoadThreadFindText",
  // Loaded once per page; a later search reads the same module.
  { args: {}, success: Schema.Boolean, staleTime: "Infinity" },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => Effect.promise(preloadThreadFindText).pipe(Effect.as(true))),
  );
}
