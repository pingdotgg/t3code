import type { HtmlPreviewTheme } from "@t3tools/contracts/preview";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/** The connection whose handlers run, so its thread reads and its answers can be matched. */
export const Client = Context.Reference<object | undefined>(
  "t3/orchestration-v2/ThreadViewers/Client",
  { defaultValue: () => undefined },
);

export class ThreadViewers extends Context.Service<
  ThreadViewers,
  {
    /** Counts a client viewing `threadId` until the enclosing scope closes. */
    readonly view: (threadId: string, client?: object) => Effect.Effect<void, never, Scope.Scope>;
    readonly whenViewed: (threadId: string) => Effect.Effect<void>;
    readonly isViewed: (threadId: string) => boolean;
    /** Whether each client reading the thread is one of `clients`. True when nobody reads it. */
    readonly isViewedOnlyBy: (threadId: string, clients: ReadonlySet<object>) => boolean;
    readonly previewTheme: (threadId: string) => HtmlPreviewTheme | undefined;
    readonly watchPreviewTheme: (threadId: string, theme: HtmlPreviewTheme) => Stream.Stream<true>;
  }
>()("t3/orchestration-v2/ThreadViewers") {}

export const layer = Layer.sync(ThreadViewers, () => {
  const viewers = new Map<string, Map<object, number>>();
  const waiting = new Map<string, Set<() => void>>();
  const previewThemes = new Map<string, Set<HtmlPreviewTheme>>();
  return ThreadViewers.of({
    view: Effect.fn("ThreadViewers.view")(function* (threadId: string, client: object = {}) {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const clients = viewers.get(threadId) ?? new Map<object, number>();
          viewers.set(threadId, clients.set(client, (clients.get(client) ?? 0) + 1));
          const listeners = waiting.get(threadId);
          if (listeners) {
            waiting.delete(threadId);
            for (const wake of listeners) wake();
          }
        }),
        () =>
          Effect.sync(() => {
            const clients = viewers.get(threadId);
            if (clients === undefined) return;
            const remaining = (clients.get(client) ?? 1) - 1;
            if (remaining > 0) clients.set(client, remaining);
            else clients.delete(client);
            if (clients.size === 0) viewers.delete(threadId);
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
    isViewedOnlyBy: (threadId, clients) =>
      (viewers.get(threadId)?.keys() ?? [].values()).every((client) => clients.has(client)),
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
