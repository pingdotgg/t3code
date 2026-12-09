import type { HtmlPreviewTheme } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export class ThreadViewers extends Context.Service<
  ThreadViewers,
  {
    /** Counts a client viewing `threadId` until the enclosing scope closes. */
    readonly view: (threadId: string) => Effect.Effect<void, never, Scope.Scope>;
    readonly isViewed: (threadId: string) => boolean;
    /** Runs `listener` when a thread gains its first viewer, until the enclosing scope closes. */
    readonly onView: (
      listener: (threadId: string) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly previewTheme: (threadId: string) => HtmlPreviewTheme | undefined;
    readonly watchPreviewTheme: (threadId: string, theme: HtmlPreviewTheme) => Stream.Stream<true>;
  }
>()("t3/orchestration-v2/ThreadViewers") {}

export const layer = Layer.sync(ThreadViewers, () => {
  const viewers = new Map<string, number>();
  const previewThemes = new Map<string, Set<HtmlPreviewTheme>>();
  const onViewListeners = new Set<(threadId: string) => void>();
  return ThreadViewers.of({
    view: Effect.fn("ThreadViewers.view")(function* (threadId: string) {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const previous = viewers.get(threadId) ?? 0;
          viewers.set(threadId, previous + 1);
          if (previous === 0) {
            for (const listener of onViewListeners) listener(threadId);
          }
        }),
        () =>
          Effect.sync(() => {
            const remaining = (viewers.get(threadId) ?? 1) - 1;
            if (remaining > 0) viewers.set(threadId, remaining);
            else viewers.delete(threadId);
          }),
      );
    }),
    isViewed: (threadId) => viewers.has(threadId),
    onView: Effect.fn("ThreadViewers.onView")(function* (listener: (threadId: string) => void) {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          onViewListeners.add(listener);
        }),
        () =>
          Effect.sync(() => {
            onViewListeners.delete(listener);
          }),
      );
    }),
    previewTheme: (threadId) => [...(previewThemes.get(threadId) ?? [])].at(-1),
    // Once a viewer leaves, use the previous viewer's palette without persisting device settings.
    watchPreviewTheme: (threadId, theme) =>
      Stream.unwrap(
        Effect.acquireRelease(
          Effect.sync(() => {
            const active = previewThemes.get(threadId) ?? new Set<HtmlPreviewTheme>();
            const entry = { ...theme };
            active.add(entry);
            previewThemes.set(threadId, active);
            return { active, entry };
          }),
          ({ active, entry }) =>
            Effect.sync(() => {
              active.delete(entry);
              if (active.size === 0) previewThemes.delete(threadId);
            }),
        ).pipe(Effect.as(Stream.succeed(true as const).pipe(Stream.concat(Stream.never)))),
      ),
  });
});
