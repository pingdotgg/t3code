import type { HtmlPreviewTheme } from "@t3tools/contracts/preview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export class ThreadViewers extends Context.Service<
  ThreadViewers,
  {
    /**
     * Counts a client viewing `threadId` until the enclosing scope closes. Mobile apps subscribe
     * only to threads they have open.
     */
    readonly view: (
      threadId: string,
      mobileApp?: boolean,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly whenViewed: (threadId: string) => Effect.Effect<void>;
    readonly isViewed: (threadId: string) => boolean;
    /**
     * Whether a client has the thread on a screen. `isViewed` is also true for a running thread
     * that a web or desktop client only keeps loaded.
     */
    readonly isOpen: (threadId: string) => boolean;
    readonly previewTheme: (threadId: string) => HtmlPreviewTheme | undefined;
    readonly watchPreviewTheme: (threadId: string, theme: HtmlPreviewTheme) => Stream.Stream<true>;
  }
>()("t3/orchestration-v2/ThreadViewers") {}

export const layer = Layer.sync(ThreadViewers, () => {
  const viewers = new Map<string, number>();
  const mobileViewers = new Map<string, number>();
  const waiting = new Map<string, Set<() => void>>();
  const previewThemes = new Map<string, Set<HtmlPreviewTheme>>();
  return ThreadViewers.of({
    view: Effect.fn("ThreadViewers.view")(function* (threadId: string, mobileApp?: boolean) {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          viewers.set(threadId, (viewers.get(threadId) ?? 0) + 1);
          if (mobileApp) mobileViewers.set(threadId, (mobileViewers.get(threadId) ?? 0) + 1);
          const listeners = waiting.get(threadId);
          if (listeners) {
            waiting.delete(threadId);
            for (const wake of listeners) wake();
          }
        }),
        () =>
          Effect.sync(() => {
            const remaining = (viewers.get(threadId) ?? 1) - 1;
            if (remaining > 0) viewers.set(threadId, remaining);
            else viewers.delete(threadId);
            if (!mobileApp) return;
            const remainingMobile = (mobileViewers.get(threadId) ?? 1) - 1;
            if (remainingMobile > 0) mobileViewers.set(threadId, remainingMobile);
            else mobileViewers.delete(threadId);
          }),
      );
    }),
    whenViewed: Effect.fn("ThreadViewers.whenViewed")((threadId) =>
      Effect.callback<void>((resume) => {
        if (viewers.has(threadId)) return resume(Effect.void);
        const listeners = waiting.get(threadId) ?? new Set<() => void>();
        waiting.set(threadId, listeners);
        const wake = () => resume(Effect.void);
        listeners.add(wake);
        return Effect.sync(() => {
          listeners.delete(wake);
          if (listeners.size === 0 && waiting.get(threadId) === listeners) waiting.delete(threadId);
        });
      }),
    ),
    isViewed: (threadId) => viewers.has(threadId),
    // Web and desktop send a theme only from an open thread; not every mobile app sends one.
    isOpen: (threadId) => previewThemes.has(threadId) || mobileViewers.has(threadId),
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
