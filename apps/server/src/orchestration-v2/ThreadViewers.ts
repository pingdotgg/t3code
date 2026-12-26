import type { HtmlPreviewTheme } from "@t3tools/contracts/preview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export interface ThreadViewersShape {
  /** Counts a client viewing `threadId` until the enclosing scope closes. */
  readonly view: (threadId: string) => Effect.Effect<void, never, Scope.Scope>;
  readonly whenViewed: (threadId: string) => Effect.Effect<void>;
  readonly isViewed: (threadId: string) => boolean;
  readonly track: <A, E, R>(
    threadId: string,
    stream: Stream.Stream<A, E, R>,
  ) => Stream.Stream<A, E, R>;
  readonly isWatched: (threadId: string) => Effect.Effect<boolean>;
  readonly previewTheme: (threadId: string) => HtmlPreviewTheme | undefined;
  readonly watchPreviewTheme: (threadId: string, theme: HtmlPreviewTheme) => Stream.Stream<true>;
}

export const make = (): ThreadViewersShape => {
  const counts = new Map<string, number>();
  const waiting = new Map<string, Set<() => void>>();
  const previewThemes = new Map<string, Set<HtmlPreviewTheme>>();
  const acquire = (threadId: string) => {
    counts.set(threadId, (counts.get(threadId) ?? 0) + 1);
    const listeners = waiting.get(threadId);
    if (listeners) {
      waiting.delete(threadId);
      for (const wake of listeners) wake();
    }
  };
  const release = (threadId: string) => {
    const remaining = (counts.get(threadId) ?? 1) - 1;
    if (remaining > 0) counts.set(threadId, remaining);
    else counts.delete(threadId);
  };
  return {
    view: Effect.fn("ThreadViewers.view")(function* (threadId: string) {
      yield* Effect.acquireRelease(
        Effect.sync(() => acquire(threadId)),
        () => Effect.sync(() => release(threadId)),
      );
    }),
    whenViewed: Effect.fn("ThreadViewers.whenViewed")((threadId) =>
      Effect.callback<void>((resume) => {
        if (counts.has(threadId)) return resume(Effect.void);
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
    isViewed: (threadId) => counts.has(threadId),
    track: (threadId, stream) =>
      Stream.suspend(() => {
        acquire(threadId);
        return stream.pipe(Stream.ensuring(Effect.sync(() => release(threadId))));
      }),
    isWatched: (threadId) => Effect.sync(() => counts.has(threadId)),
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
  };
};

/**
 * Counts the client subscriptions following each thread, so both commit scheduling and work
 * that needs the user's eyes on a thread (such as a sign-in terminal) share one counter.
 */
export class ThreadViewers extends Context.Service<ThreadViewers, ThreadViewersShape>()(
  "t3/orchestration-v2/ThreadViewers",
) {}

export const layer = Layer.sync(ThreadViewers, make);
