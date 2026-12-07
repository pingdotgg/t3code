import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/** The composer's part of a keybinding `when` context, as apps/web's getShortcutContext reads it. */
export interface ComposerShortcutFlags {
  readonly composerEmpty: boolean;
  readonly composerRequiresModifier: boolean;
}

export interface ComposerShortcutsShape {
  /** The thread's newest composer's flags, now and on every change; null while none is open. */
  readonly watch: (threadId: string) => Stream.Stream<ComposerShortcutFlags | null>;
  /** Shows `flags` as the thread's composer's while the returned stream runs. */
  readonly publish: (threadId: string, flags: ComposerShortcutFlags) => Stream.Stream<never>;
}

const make = (): ComposerShortcutsShape => {
  const published = new Map<string, Array<ComposerShortcutFlags>>();
  const watchers = new Map<string, Set<(flags: ComposerShortcutFlags | null) => void>>();
  const current = (threadId: string) => published.get(threadId)?.at(-1) ?? null;
  const notify = (threadId: string) => {
    for (const watcher of watchers.get(threadId) ?? []) watcher(current(threadId));
  };
  return {
    watch: (threadId) =>
      Stream.callback<ComposerShortcutFlags | null>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const watcher = (flags: ComposerShortcutFlags | null) =>
              Queue.offerUnsafe(queue, flags);
            const set = watchers.get(threadId) ?? new Set();
            set.add(watcher);
            watchers.set(threadId, set);
            watcher(current(threadId));
            return watcher;
          }),
          (watcher) =>
            Effect.sync(() => {
              const set = watchers.get(threadId);
              set?.delete(watcher);
              if (set?.size === 0) watchers.delete(threadId);
            }),
        ),
      ),
    publish: (threadId, flags) =>
      Stream.callback<never>(() =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const entry = { ...flags };
            published.set(threadId, [...(published.get(threadId) ?? []), entry]);
            notify(threadId);
            return entry;
          }),
          (entry) =>
            Effect.sync(() => {
              const remaining = (published.get(threadId) ?? []).filter((item) => item !== entry);
              if (remaining.length === 0) published.delete(threadId);
              else published.set(threadId, remaining);
              notify(threadId);
            }),
        ),
      ),
  };
};

/**
 * apps/web reads the composer when it resolves any chat shortcut; here the thread's composer
 * publishes what it adds, for the thread's and side chat's own shortcut handling. One per window.
 */
export class ComposerShortcuts extends Context.Reference<ComposerShortcutsShape>(
  "@t3tools/web-effect/components/composer/ComposerShortcuts",
  { defaultValue: make },
) {}
